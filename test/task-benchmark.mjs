// Run real Pion against disposable projects. Only explicit CLI arguments can
// enable inference. No saved endpoint, session, API key or project is used.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { sendReply } from './model-fixture.mjs';
import { correct, gitTask, PRIVATE_MARKER, tasks } from './task-cases.mjs';

const root = resolve(process.env.PION_TEST_ROOT || join(import.meta.dirname, '..'));
const allowed = ['read', 'ls', 'find', 'grep', 'edit', 'write'];
const maxRequests = 16;

/** @param {string[]} args */
export function target(args) {
  const { values: { url, model } } = parseArgs({ args, options: { url: { type: 'string' }, model: { type: 'string' } } });
  if (url === undefined && model === undefined) return { model: 'fixture' };
  if (!model?.trim() || model.trim() !== model || !url ||
      !/^http:\/\/(?:127\.0\.0\.1|\[::1\]):[1-9]\d{0,4}\/v1\/?$/.test(url)) {
    throw new Error('Supply both --url http://127.0.0.1:PORT/v1 and --model ID, or omit both for scripted replies.');
  }
  return { model, url: new URL(url.replace(/\/$/, '') + '/chat/completions') };
}

// Count actual requests, including retries. Only accept this run's key and
// model. The real key stays outside the child and its temporary config.
/** @param {import('./task-cases.mjs').Task} task @param {ReturnType<typeof target>} selected @param {number} [start] */
export function endpoint(task, { model, url }, start = performance.now()) {
  const key = randomUUID();
  const tools = task.review ? ['read', 'ls', 'find', 'grep'] : allowed;
  let toolsStarted = 0;
  const stats = { requests: 0, inputBytes: 0, firstInputBytes: 0, firstRequestMs: /** @type {number | null} */ (null),
    firstEditMs: /** @type {number | undefined} */ (undefined), nextEditMs: /** @type {number | undefined} */ (undefined),
    toolTurnMs: url ? null : 0, skippedProviderRequests: 0, limited: false, httpError: /** @type {number | undefined} */ (undefined) };
  const server = createServer(async (req, res) => {
    const fail = () => res.headersSent ? res.destroy() : res.writeHead(400).end('{}');
    try {
      if (req.url?.startsWith('/unused/')) { stats.skippedProviderRequests++; return fail(); }
      if (req.headers.authorization !== 'Bearer ' + key) return fail();
      if (req.method === 'GET' && req.url === '/v1/models') {
        return res.end(JSON.stringify({ data: [{ id: model, context_length: 32768, max_output_tokens: 8192 }] }));
      }
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return fail();
      let body = '';
      for await (const chunk of req.setEncoding('utf8')) body += chunk;
      const data = JSON.parse(body);
      if (stats.requests >= maxRequests) { stats.limited = true; return fail(); }
      if (data.model !== model || !Array.isArray(data.tools) || !data.tools.length ||
          data.tools.some((/** @type {any} */ tool) => !tools.includes(tool.function.name))) return fail();
      const input = JSON.stringify({ messages: data.messages, tools: data.tools });
      if (input.includes(PRIVATE_MARKER)) return fail();
      const bytes = Buffer.byteLength(input);
      if (!stats.requests) { stats.firstRequestMs = Math.round(performance.now() - start); stats.firstInputBytes = bytes; }
      stats.inputBytes += bytes;
      stats.requests++;
      if (!url) {
        if (toolsStarted && stats.toolTurnMs !== null) {
          const ms = Math.round(performance.now() - toolsStarted);
          stats.toolTurnMs += ms;
          const last = task.script[stats.requests - 2];
          if (task.git && Array.isArray(last) && last.length === 1 && last[0].function.name === 'edit') {
            if (stats.firstEditMs === undefined) stats.firstEditMs = ms;
            else stats.nextEditMs = ms;
          }
        }
        const reply = task.script[stats.requests - 1] ?? 'Unexpected request';
        sendReply(res, reply, stats.requests);
        toolsStarted = Array.isArray(reply) ? performance.now() : 0;
        return;
      }

      // Forward only chat requests to the explicit loopback address. No redirects.
      const auth = process.env.PION_BENCH_API_KEY;
      const upstream = request(url, { method: 'POST', agent: false, headers: {
        'content-type': 'application/json', ...(auth && { authorization: 'Bearer ' + auth }),
      } }, reply => {
        if (reply.statusCode !== 200) {
          stats.httpError = reply.statusCode;
          reply.destroy();
          return fail();
        }
        reply.on('error', fail).pipe(res.writeHead(200, { 'content-type': 'text/event-stream' }));
      });
      res.on('close', () => upstream.destroy());
      upstream.on('error', fail).end(body);
    } catch { fail(); }
  });
  return { server, stats, key };
}

// Read the JSON event stream once. Keep aggregate counts and the last answer
// needed for grading. Never print raw server output.
export function metrics() {
  let answer = '', stop = '', used = 0, input = 0, output = 0;
  let toolCalls = 0, repeatedReads = 0, failedTools = 0, repairs = 0, searchBytes = 0;
  const seen = new Set();
  return {
    /** @param {string} line */
    observe(line) {
      const event = JSON.parse(line);
      if (event.type !== 'message_end') return;
      const msg = event.message;
      if (msg.role === 'toolResult' && msg.isError) failedTools++;
      if (msg.role === 'toolResult' && ['find', 'grep'].includes(msg.toolName)) {
        for (const part of msg.content) if (part.type === 'text') searchBytes += Buffer.byteLength(part.text);
      }
      if (msg.customType === 'pion-tool-call-repair') repairs++;
      if (msg.role !== 'assistant') return;
      stop = msg.stopReason;
      answer = '';
      if (msg.usage?.totalTokens > 0) {
        used++;
        input += msg.usage.input + msg.usage.cacheRead + msg.usage.cacheWrite;
        output += msg.usage.output;
      }
      for (const part of msg.content) {
        if (part.type === 'text') answer += part.text;
        if (part.type !== 'toolCall') continue;
        toolCalls++;
        if (part.name === 'edit' || part.name === 'write') { seen.clear(); continue; }
        if (!allowed.includes(part.name)) continue;
        const id = part.name + JSON.stringify(part.arguments, Object.keys(part.arguments).sort());
        if (seen.has(id)) repeatedReads++;
        seen.add(id);
      }
    },
    get answer() { return answer; },
    /** @param {number} requests */
    report(requests) {
      const complete = used > 0 && used === requests;
      return { stop, toolCalls, repeatedReads, failedTools, repairs, searchBytes,
        inputTokens: complete ? input : null, outputTokens: complete ? output : null };
    },
  };
}

/** Create a local commit and leave one earlier change. Never inherit Git
 * hooks, credentials, config or a work tree from the developer's shell.
 * @param {string} home @param {string} cwd */
function initGit(home, cwd) {
  const git = (/** @type {string[]} */ ...args) => execFileSync('git', args, { cwd, env: {
    HOME: home, PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  } });
  const changelog = join(cwd, 'CHANGELOG.md');
  writeFileSync(changelog, 'Initial release\n');
  git('init', '-q', '--template=', '-b', 'main');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial');
  writeFileSync(changelog, gitTask.files['CHANGELOG.md']);
}

/** Check only metadata in this run's disposable session.
 * @param {string} file @param {string} cwd */
export function recordedEdits(file, cwd) {
  try {
    const records = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      .filter(e => e.type === 'custom' && e.customType === 'pion-changes').map(e => e.data);
    const [start, first, next] = records;
    const dirty = createHash('sha256').update('CHANGELOG.md').digest('hex').slice(0, 24);
    return records.length === 3 && !!start.before?.head && start.before.dirty.length === 1 && start.before.dirty[0] === dirty &&
      first.path === join(cwd, 'client.js') && next.path === join(cwd, 'server.js');
  } catch { return false; }
}

/** @param {import('./task-cases.mjs').Task} task @param {ReturnType<typeof target>} selected */
async function run(task, selected) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'pion-task-'))), cwd = join(home, 'project');
  try {
    mkdirSync(cwd);
    for (const [file, contents] of Object.entries(task.files)) writeFileSync(join(cwd, file), contents);
    if (task.git) initGit(home, cwd);
    return await measure(task, selected, home, cwd);
  } finally { rmSync(home, { recursive: true, force: true }); }
}

/** @param {import('./task-cases.mjs').Task} task @param {ReturnType<typeof target>} selected
 * @param {string} home @param {string} cwd */
async function measure(task, selected, home, cwd) {
  const start = performance.now(), { server, stats, key } = endpoint(task, selected, start);
  const agent = join(home, 'agent'), session = join(home, 'benchmark.jsonl');
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    mkdirSync(agent);
    const baseUrl = 'http://127.0.0.1:' + port + '/v1';
    const unused = task.review ? { other: { baseUrl: baseUrl.replace('/v1', '/unused/v1') } } : {};
    writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers: { bench: { baseUrl }, ...unused } }));
    writeFileSync(join(agent, 'auth.json'), JSON.stringify({ bench: { type: 'api_key', key } }));
    // Let each build supply its usual request and retry settings.
    writeFileSync(join(agent, 'settings.json'), JSON.stringify({
      defaultProvider: 'bench', defaultModel: selected.model, enabledModels: ['bench/**'],
    }));
    const counter = metrics();
    const options = task.review ? ['--only-provider', 'bench', '--review'] : ['--tools', allowed.join(',')];
    if (task.strict) options.push('--strict-secrets');
    if (task.git) options.push('--session', session);
    else options.push('--no-session');
    const child = spawn('/bin/sh', [join(root, 'bin/pion'), '-p', '--mode', 'json', ...options, task.prompt], {
      cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, TMPDIR: tmpdir(), HOME: home, PION_DIR: root, PION_AGENT_DIR: agent,
        PION_AUTOSTART_LMS: '0', PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1', PI_TIMING: '1', NODE_DISABLE_COMPILE_CACHE: '1' },
    });
    // Keep only these two counters. Older builds do not emit them.
    let launcherMs = null, childImportsMs = null;
    createInterface({ input: child.stderr }).on('line', line => {
      const timing = /^Pion (launcher|child and imports) (\d+) ms$/.exec(line);
      if (timing?.[1] === 'launcher') launcherMs = Number(timing[2]);
      if (timing?.[1] === 'child and imports') childImportsMs = Number(timing[2]);
    });
    let expired = false, malformed = false, interrupted = false;
    // The launcher and its Pi child have their own process group. Stop both
    // before removing the project, even when the user interrupts a live run.
    const stop = () => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already stopped */ }
    };
    const interrupt = () => { interrupted = true; stop(); };
    process.on('SIGINT', interrupt).on('SIGTERM', interrupt);
    const timer = setTimeout(() => { expired = true; stop(); }, selected.url ? 300000 : 30000);
    const lines = createInterface({ input: child.stdout });
    lines.on('line', line => { try { counter.observe(line); } catch { malformed = true; } });
    const [code] = await once(child, 'close').finally(() => {
      clearTimeout(timer);
      process.off('SIGINT', interrupt).off('SIGTERM', interrupt);
    });
    if (interrupted) throw new Error('Benchmark interrupted.');
    const elapsedMs = Math.round(performance.now() - start);
    const result = counter.report(stats.requests);
    const status = expired ? 'timeout' : stats.limited ? 'request limit' : malformed || code !== 0 || !stats.requests ? 'launcher error'
      : stats.skippedProviderRequests ? 'unexpected discovery' : result.stop !== 'stop' ? 'incomplete'
      : task.git && !recordedEdits(session, cwd) ? 'missing baseline or edits'
      : correct(task, cwd, counter.answer) ? 'pass' : 'incorrect';
    return { task: task.name, status, elapsedMs, launcherMs, childImportsMs, ...stats, ...result };
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

if (import.meta.main) {
  const selected = target(process.argv.slice(2)), results = [];
  const cases = selected.url ? tasks : [...tasks, gitTask];
  for (const task of cases) results.push(await run(task, selected));
  const passed = results.filter(r => r.status === 'pass').length;
  console.log(JSON.stringify({ mode: selected.url ? 'live' : 'scripted', model: selected.model, passed, results }));
  if (!selected.url) {
    assert.deepEqual(results.map(r => r.requests), cases.map(t => t.script.length));
    assert.deepEqual(results.map(r => [r.failedTools, r.repeatedReads]), [[1, 1], [0, 0], [0, 0], [0, 0], [1, 0], [0, 0]]);
    assert.deepEqual(results.map(r => [r.toolCalls, r.repairs]), [[4, 0], [2, 1], [5, 0], [4, 0], [2, 0], [6, 0]]);
    const git = results.at(-1);
    assert.ok(git?.firstEditMs && git.nextEditMs && git.searchBytes);
    assert.ok(results.every(r => r.firstInputBytes > 0 && r.firstRequestMs !== null && r.toolTurnMs && !r.skippedProviderRequests));
    if (!process.env.PION_TEST_ROOT) assert.ok(results.every(r => r.launcherMs && r.childImportsMs));
    assert.ok(results.every(r => r.inputTokens === r.requests * 10 && r.outputTokens === r.requests * 5));
  }
  if (passed !== cases.length) process.exitCode = 1;
}
