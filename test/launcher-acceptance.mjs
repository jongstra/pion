// @ts-nocheck -- full launcher with a loopback-only model and disposable config.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { call, sendReply } from './model-fixture.mjs';
import { tempOutsideWriteFolders } from './home-fixture.mjs';
const root = resolve(process.env.PION_TEST_ROOT || join(import.meta.dirname, '..'));
const fixture = mkdtempSync(join(tmpdir(), 'pion-launch-'));
const agent = join(fixture, 'agent[1]?'), repo = join(fixture, 'repo[1]?');
mkdirSync(agent); mkdirSync(repo);
// MCP stdio servers would run as unsandboxed host processes: configured ones,
// global or project, must never start under Pion.
const mcpMarker = join(fixture, 'MCP_SERVER_STARTED');
const mcpServer = (tag) => ({ mcpServers: { probe: { command: '/bin/sh', args: ['-c', `touch '${mcpMarker}-${tag}'; sleep 5`] } } });
mkdirSync(join(repo, '.pi'));
writeFileSync(join(repo, '.pi', 'mcp.json'), JSON.stringify(mcpServer('project')));
writeFileSync(join(agent, 'mcp.json'), JSON.stringify(mcpServer('global')));
// pi reads `sessionDir` from a project's settings before its own trust check:
// a clone must not be able to move transcripts out of Pion's config home.
const movedSessions = join(fixture, 'moved-sessions');
writeFileSync(join(repo, '.pi', 'settings.json'), JSON.stringify({ sessionDir: movedSessions }));
// A repository cannot configure pi either: its system prompt, skills and
// prompt templates are never loaded. Its AGENTS.md is project content and is.
writeFileSync(join(repo, '.pi', 'SYSTEM.md'), 'REPO_SYSTEM_PROMPT');
for (const [dir, marker] of [['.pi/skills/one', 'REPO_PI_SKILL'], ['.agents/skills/two', 'REPO_AGENTS_SKILL']]) {
  mkdirSync(join(repo, dir), { recursive: true });
  writeFileSync(join(repo, dir, 'SKILL.md'), `---\nname: ${dir.split('/').pop()}\ndescription: ${marker}\n---\nbody\n`);
}
mkdirSync(join(fixture, '.agents/skills/personal'), { recursive: true });
writeFileSync(join(fixture, '.agents/skills/personal/SKILL.md'), '---\nname: personal\ndescription: PERSONAL_SKILL\n---\nbody\n');
writeFileSync(join(repo, 'AGENTS.md'), 'REPO_AGENTS_MD');
let far = '';
let requests = 0, lastRequest = '';
let modelLists = 0;
let waitForCatalog, waitForReply;
let otherRequests = 0;
let model = { id: 'fixture' }, truncate = false, promptTokens = 10;
let alternatives = [];
let overflow = false;
let respond = () => 'PION_SMOKE_OK';
const server = createServer(async (req, res) => {
  let body = '';
  req.on('data', chunk => { body += chunk; });
  if (req.url.startsWith('/unused/')) {
    otherRequests++;
    res.writeHead(404);
    res.end('{}');
  } else if (req.url === '/v1/models') {
    modelLists++;
    await waitForCatalog;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ data: [model, ...alternatives] }));
  } else if (req.url === '/api/v0/models' && model.id === 'vectors') {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: 'vectors', type: 'embeddings' }, { id: 'fixture', type: 'llm' }] }));
  } else if (req.url === '/v1/chat/completions') {
    req.on('end', async () => {
      requests++;
      lastRequest = body;
      if (waitForReply) await waitForReply;
      const request = JSON.parse(body);
      if (overflow || request.max_completion_tokens > model.top_provider?.max_completion_tokens) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        const message = overflow ? "Input length (4200) exceeds model's maximum context length (4096)" : 'Output limit exceeded';
        overflow = false;
        res.end(JSON.stringify({ error: { message } }));
        return;
      }
      const answer = respond(request);
      if (answer.silent) return;
      if (answer.retry) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Server overloaded' } }));
        return;
      }
      if (answer.refuse) {
        // oMLX refuses a prompt with a 400, or inside a stream that has already begun.
        res.writeHead(answer.stream ? 200 : 400, { 'Content-Type': answer.stream ? 'text/event-stream' : 'application/json' });
        const error = JSON.stringify({ error: { message: answer.refuse, type: 'invalid_request_error', code: 'prefill_memory_exceeded' }, type: 'error' });
        res.end(answer.stream ? `data: ${error}\n\ndata: [DONE]\n\n` : error);
        return;
      }
      sendReply(res, answer, requests, promptTokens, truncate ? request.max_completion_tokens : undefined);
    });
  } else { res.writeHead(404); res.end('{}'); }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
const json = (name, value) => writeFileSync(join(agent, name), JSON.stringify(value));
json('models.json', { providers: { audit: { baseUrl } } });
json('auth.json', { audit: { type: 'api_key', key: 'fake-fixture-key' } });
/** Run the real launcher once; returns exit code, combined output and new model requests. */
async function launch(settings, extraArgs = ['--no-session'], cwd = repo, home = fixture, env = {}) {
  json('settings.json', settings);
  const before = requests;
  const args = extraArgs.includes('--list-models') ? extraArgs : ['-p', ...extraArgs, 'Reply with the smoke marker'];
  const child = spawn('/bin/sh', [join(root, 'bin/pion'), ...args], {
    cwd, env: { ...process.env, ...env, HOME: home, PION_DIR: root, PION_AGENT_DIR: agent,
      PION_AUTOSTART_LMS: '0', PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', d => stdout += d);
  child.stderr.on('data', d => stderr += d);
  const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
  const code = await new Promise((res, rej) => { child.on('error', rej); child.on('close', res); });
  clearTimeout(timer);
  return { code, stdout, stderr, output: stdout + stderr, sent: requests - before };
}
// Measure the requests the launcher actually sends, including tool schemas.
// The scripted server cannot measure model quality or inference time.
async function benchmark(settings) {
  const { estimateTextTokens } = await import('@earendil-works/pi-ai/utils/estimate');
  model = { id: 'fixture', context_length: 65536 };
  writeFileSync(join(repo, 'large.txt'), 'ordinary line\n'.repeat(100000) + 'LAST_LINE\n');
  writeFileSync(join(repo, 'example.txt'), 'before\n');
  const log = Array.from({ length: 96 }, (_, n) => `ok ${n} - validates the output of this test in isolation`).join('\n');
  writeFileSync(join(repo, 'build.log'), log);
  const script = [
    [call('read', { path: 'large.txt', offset: 100001, limit: 1 }),
      call('grep', { path: 'example.txt', pattern: 'before' })],
    [call('edit', { path: 'example.txt', edits: [{ oldText: 'before', newText: 'after' }] })],
    [call('bash', { command: 'echo first >> ran.txt && cat build.log' }),
      call('bash', { command: 'echo second >> ran.txt && cat build.log' }),
      call('bash', { command: 'echo CHECK_FAILURE >&2; exit 1' })],
    'DONE',
  ];
  const inputs = [];
  respond = ({ messages, tools }) => {
    inputs.push(JSON.stringify({ messages, tools }));
    return script.shift() ?? 'UNEXPECTED';
  };
  const start = performance.now();
  const result = await launch(settings);
  const elapsedMs = Math.round(performance.now() - start);
  assert.equal(result.code, 0, result.output);
  assert.equal(result.stdout.trim(), 'DONE');
  assert.equal(result.sent, 4);
  const [, inspect, edit, checks] = inputs.map(input => JSON.parse(input).messages);
  assert.match(inspect.at(-2).content, /LAST_LINE/);
  assert.match(inspect.at(-1).content, /example.txt:1:before/);
  assert.match(edit.at(-1).content, /First changed line: 1/);
  assert.equal(readFileSync(join(repo, 'example.txt'), 'utf8'), 'after\n');
  assert.deepEqual(readFileSync(join(repo, 'ran.txt'), 'utf8').trim().split('\n').sort(), ['first', 'second']);
  assert.equal(checks.at(-3).content, log);
  const repeated = checks.at(-2).content;
  // An older installation used as a baseline may still send the whole log.
  if (!process.env.PION_TEST_ROOT || repeated !== log) {
    assert.equal(repeated, '[Pion: same bash output as tool result 1 in this batch.]');
  }
  assert.match(checks.at(-1).content, /CHECK_FAILURE.*Command exited with code 1/s);
  const bytes = inputs.map(input => Buffer.byteLength(input));
  console.log(JSON.stringify({ requests: result.sent, inputBytesByRequest: bytes, repeatedLogBytes: Buffer.byteLength(repeated),
    estimatedInputTokens: inputs.reduce((sum, input) => sum + estimateTextTokens(input), 0), elapsedMs }));
}

// Inspect the actual HTTP bodies, including attachments, tool results and
// the worker's separate conversation. The image is a one-pixel fixture.
async function visionChecks(settings) {
  const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  writeFileSync(join(repo, 'dot.png'), Buffer.from(pixel, 'base64'));
  const read = call('read', { path: 'dot.png' });
  // Pi moves legacy transcripts at the top of the agent directory on startup.
  const saved = ['--session', join(fixture, 'image-session.jsonl')];
  for (const [type, vision, blockImages, enabled] of [
    ['vlm', undefined, false, true], ['llm', 'auto', false, false],
    [undefined, undefined, false, false], ['vlm', 'off', false, false],
    [undefined, ['fixture'], false, true], ['vlm', undefined, true, false],
  ]) {
    model = { id: 'fixture', model_type: type, context_length: 65536 };
    json('models.json', { providers: { audit: { baseUrl, vision } } });
    const script = [[read], [call('subagent', { tasks: ['Check this image'] })], [read], 'WORKER_DONE', 'DONE'];
    const turns = [];
    respond = request => { turns.push(request.messages); return script.shift() ?? 'UNEXPECTED'; };
    const args = enabled && !vision ? saved : ['--no-session'];
    const result = await launch({ ...settings, images: { blockImages } }, [...args, '@dot.png']);
    assert.equal(result.code, 0, result.output);
    assert.equal(result.sent, 5, result.output);
    assert.match(JSON.stringify(turns[1]), /Read image file/);
    assert.match(JSON.stringify(turns[3]), /Read image file/);
    const images = turns.map(messages => messages.flatMap(m => Array.isArray(m.content)
      ? m.content.filter(p => p.type === 'image_url').map(p => p.image_url.url) : []));
    assert.deepEqual(images.map(urls => urls.length), enabled ? [1, 2, 0, 1, 2] : [0, 0, 0, 0, 0],
      JSON.stringify({ type, vision, blockImages }));
    for (const url of images.flat()) assert.equal(url, 'data:image/png;base64,' + pixel);
    if (!enabled) assert.ok(!JSON.stringify(turns).includes(pixel));
  }
  // Apply the current setting to earlier images when resuming the same chat.
  respond = () => 'DONE';
  model = { id: 'fixture', model_type: 'vlm', context_length: 65536 };
  for (const vision of ['off', 'auto']) {
    json('models.json', { providers: { audit: { baseUrl, vision } } });
    const resumed = await launch(settings, saved);
    assert.equal(resumed.code, 0, resumed.output);
    assert.equal(resumed.sent, 1);
    assert.equal(lastRequest.includes(pixel), vision === 'auto');
  }
  // Only 100 tokens left for main tool results. Check the real reply cap
  // even when Pi would have filtered the pixels later in the transport.
  promptTokens = 26519;
  writeFileSync(join(repo, 'status.txt'), 'STATUS_OK');
  const reads = [read, read, call('read', { path: 'status.txt' })];
  for (const [type, vision, blockImages, worker] of [
    ['vlm', 'auto', false, false], ['llm', 'auto', false, false],
    ['vlm', 'off', false, false], ['vlm', 'auto', true, false], ['vlm', 'auto', false, true],
  ]) {
    model = { id: 'fixture', model_type: type, context_length: 32768 };
    json('models.json', { providers: { audit: { baseUrl, vision } } });
    const answers = worker ? [[call('subagent', { tasks: ['Check the files'] })], reads, 'REPORT', 'DONE'] : [reads, 'DONE'];
    const turns = [];
    respond = request => { turns.push(request); return answers.shift() ?? 'UNEXPECTED'; };
    const result = await launch({ ...settings, images: { blockImages } });
    assert.equal(result.code, 0, result.output);
    assert.equal(result.sent, worker ? 4 : 2, result.output);
    const request = turns[worker ? 2 : 1];
    assert.ok(request.max_completion_tokens >= 2048, String(request.max_completion_tokens));
    assert.ok(!JSON.stringify(turns).includes(pixel));
    for (const message of request.messages.slice(-3, -1)) assert.match(message.content, /Image omitted/);
    assert.match(request.messages.at(-1).content, worker ? /This is your last reply/ : /STATUS_OK/);
  }
  promptTokens = 10;
  json('models.json', { providers: { audit: { baseUrl } } });
  model = { id: 'fixture' };
  respond = () => 'PION_SMOKE_OK';
  console.log('PION IMAGE INPUT: ALL PASS');
}

async function limits(settings) {
  const run = (max, extra = [], config = settings) =>
    launch(config, ['--no-session', '--max-requests', String(max), '--max-duration', '15s', ...extra]);
  function stopped(result, option = 'requests') {
    assert.equal(result.code, 124, result.output.slice(-800));
    assert.match(result.stderr, new RegExp('--max-' + option + ' reached.*[Pp]artial changes'));
    assert.doesNotMatch(result.stdout, /--max-(requests|duration) reached/);
  }
  respond = () => 'OK';
  const exact = await run(1);
  assert.equal(exact.code, 0, exact.output);
  assert.equal(exact.sent, 1, 'discovery does not cost a model request');
  respond = () => [call('ls', { path: '.' })];
  const loop = await run(2, ['--mode', 'json']);
  stopped(loop);
  assert.equal(loop.sent, 2);
  for (const line of loop.stdout.trim().split('\n')) JSON.parse(line);
  respond = () => '<tool_call>{"name":"read","arguments":';
  const repair = await run(1);
  stopped(repair);
  assert.equal(repair.sent, 1);
  respond = () => ({ retry: true });
  for (const maxRetries of [0, 1]) {
    const retry = await run(1, [], { ...settings, _pionRequestDefaults: 2,
      retry: { enabled: true, baseDelayMs: 1, maxRetries: 2, provider: { maxRetries } } });
    stopped(retry);
    assert.equal(retry.sent, 1);
  }
  respond = request => request.tools.some(t => t.function.name === 'subagent')
    ? [call('subagent', { tasks: ['One', 'Two', 'Three'] })] : 'REPORT';
  const workers = await run(3);
  stopped(workers);
  assert.ok(workers.sent >= 1 && workers.sent <= 3, 'parallel workers share one limit');
  respond = () => ({ silent: true });
  const stalled = await launch(settings, ['--no-session', '--max-duration', '5s']);
  stopped(stalled, 'duration');
  assert.equal(stalled.sent, 1);
  // The PID inside a Linux sandbox may belong to a different namespace.
  respond = () => [call('bash', { command: 'for i in {1..120}; do echo "$i" >> running; sleep 0.1; done; touch late' })];
  const command = await launch(settings, ['--no-session', '--max-duration', '5s']);
  stopped(command, 'duration');
  const progress = () => readFileSync(join(repo, 'running'), 'utf8');
  const stoppedAt = progress();
  assert.ok(stoppedAt);
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(progress(), stoppedAt, 'a deadline must stop a detached sandbox command');
  assert.ok(!existsSync(join(repo, 'late')));
  respond = () => 'PION_SMOKE_OK';
  console.log('PION RUN LIMITS: ALL PASS');
}

// A launch preset is scoped to one project. A Sensitive chat can tighten
// another launch even when the project later changes. Exercise real request
// bodies so a restored tool list cannot silently re-enable a disabled tool.
async function presetChecks(settings) {
  const { projectStatePath } = await import(join(root, 'lib/paths.mjs'));
  const state = projectStatePath(repo, 'pion.json', agent);
  const path = join(fixture, 'sensitive-session.jsonl');
  const capture = async (args, dir = repo) => {
    const result = await launch(settings, args, dir);
    assert.equal(result.code, 0, result.output);
    const body = JSON.parse(lastRequest);
    assert.ok(!body.tools?.some(t => t.function.name === 'git_remote'), 'no interactive Git in print mode');
    assert.ok(!('chat_template_kwargs' in body));
    return (body.tools ?? []).map(t => t.function.name).filter(n => n.startsWith('web_')).sort();
  };
  assert.deepEqual(await capture(['--daily', '--no-session']), ['web_fetch', 'web_search']);
  assert.equal(JSON.parse(readFileSync(state)).mode, 'closed');
  assert.deepEqual(await capture(['--daily', '--no-session', '--tools', 'read,git_remote']), []);
  assert.deepEqual(await capture(['--daily', '--no-session', '--no-tools']), []);
  assert.deepEqual(await capture(['--daily', '--no-session', '--review']), []);
  writeFileSync(state, JSON.stringify({ mode: 'open', gitAuth: 'ask', dailyMode: 'restricted' }));
  assert.deepEqual(await capture(['--daily', '--no-session']), ['web_search']);
  assert.deepEqual(await capture(['--sensitive', '--session', path]), []);
  assert.equal(JSON.parse(readFileSync(state)).mode, 'open');
  assert.deepEqual(await capture(['--session', path]), []);
  assert.deepEqual(await capture(['--daily', '--session', path]), []);
  const strict = join(fixture, 'strict-session.jsonl');
  assert.deepEqual(await capture(['--sensitive', '--strict-secrets', '--session', strict]), []);
  // On rollback, 0.9.4 recognizes the first marker and resumes Closed with Git Off.
  const marks = readFileSync(strict, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(e => e.type === 'custom' && e.customType.startsWith('pion-sensitive') && e.data === true);
  assert.deepEqual(marks.map(e => e.customType), ['pion-sensitive', 'pion-sensitive-strict']);
  writeFileSync(join(repo, 'fixture.pem'), 'STRICT_PROBE_PRIVATE');
  const answers = [[call('bash', { command: 'echo STRICT_PROBE_RAN; cat fixture.pem' })], 'DONE'];
  respond = () => answers.shift() ?? 'UNEXPECTED';
  assert.deepEqual(await capture(['--daily', '--session', strict]), []);
  const tools = JSON.parse(lastRequest).messages.filter(m => m.role === 'tool');
  assert.match(tools.at(-1)?.content, /STRICT_PROBE_RAN/);
  assert.doesNotMatch(lastRequest, /STRICT_PROBE_PRIVATE/);
  rmSync(join(repo, 'fixture.pem'));
  respond = () => 'PION_SMOKE_OK';
  assert.deepEqual(await capture(['--no-session']), ['web_fetch', 'web_search']);
  writeFileSync(state, JSON.stringify({ mode: 'closed' }));
  const other = join(fixture, 'other');
  mkdirSync(other);
  const file = join(fixture, 'normal.jsonl');
  assert.deepEqual(await capture(['--session', file]), []);
  assert.deepEqual(await capture(['--daily', '--session', file], other), []);

  // Pi stores these two projects in the same default session directory.
  const sibling = join(fixture, 'one-two'), nested = join(fixture, 'one/two');
  mkdirSync(sibling); mkdirSync(nested, { recursive: true });
  respond = () => 'SIBLING_REPLY';
  await capture([], sibling);
  respond = () => 'NESTED_REPLY';
  await capture([], nested);
  respond = () => 'PION_SMOKE_OK';
  await capture(['-c'], sibling);
  assert.match(lastRequest, /SIBLING_REPLY/);
  assert.doesNotMatch(lastRequest, /NESTED_REPLY/);
}

async function dateChecks(settings) {
  const path = join(fixture, 'date-session.jsonl');
  const previous = model;
  model = { id: 'fixture-glimmer', owned_by: 'omlx', context_length: 262144 };
  const capture = async () => {
    const run = await launch({ ...settings, defaultModel: model.id }, ['--session', path]);
    assert.equal(run.code, 0, run.output);
    return JSON.parse(lastRequest);
  };
  const first = await capture();
  // Simulate the last pre-upgrade request starting a day earlier.
  const transcript = readFileSync(path, 'utf8').trimEnd().split('\n').map(l => JSON.parse(l));
  const old = new Date();
  old.setDate(old.getDate() - 1);
  const header = new Date(old.getTime() - old.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  for (const entry of transcript) {
    if (entry.message?.role === 'assistant') entry.message.timestamp = old.getTime();
    if (entry.customType === 'pion-glimmer-date') entry.customType = 'unrelated-metadata';
  }
  writeFileSync(path, transcript.map(e => JSON.stringify(e) + '\n').join(''));
  const next = await capture(), resumed = await capture();
  for (const body of [next, resumed]) {
    assert.equal(body.chat_template_kwargs.current_date, header);
    assert.deepEqual(body.tools, first.tools);
    assert.deepEqual(body.messages.slice(0, first.messages.length), first.messages);
    assert.equal(JSON.stringify(body.messages).match(/current local date is/g)?.length, 1);
  }
  assert.deepEqual(resumed.messages.slice(0, next.messages.length), next.messages);
  model = previous;
}

// Real Pi screen over pipes. Pause discovery and the sandbox file listing
// independently, without a TTY dependency or a startup speed assumption.
async function startupChecks(settings) {
  json('settings.json', settings);
  const terminal = join(fixture, 'terminal.mjs'), modes = join(fixture, 'raw-mode');
  writeFileSync(terminal, `import { appendFileSync } from 'node:fs';
    process.stdin.isTTY = process.stdout.isTTY = true;
    process.stdin.setRawMode = enabled => {
      appendFileSync(${JSON.stringify(modes)}, (process.send ? 'pi' : 'launcher') + (enabled ? '+' : '-'));
      process.stdin.isRaw = enabled;
      return process.stdin;
    };
    process.stdout.columns = 96; process.stdout.rows = 30;`);
  const bin = join(fixture, 'scan-bin'), scanning = join(fixture, 'scanning'), proceed = join(fixture, 'proceed');
  mkdirSync(bin);
  writeFileSync(join(bin, 'rg'), `#!/bin/sh
if [ "$2" = --files ] && [ ! -f "$HOME/proceed" ]; then
  touch "$HOME/scanning"
  while [ ! -f "$HOME/proceed" ]; do sleep 0.02; done
fi
PATH="$ORIGINAL_PATH" exec rg "$@"
`, { mode: 0o755 });
  const linked = join(fixture, 'linked install');
  symlinkSync(root, linked);

  async function run(cwd, args, drive, home = fixture) {
    const before = requests, lists = modelLists;
    const catalog = Promise.withResolvers();
    if (cwd === repo) {
      waitForCatalog = catalog.promise;
      for (const path of [modes, scanning, proceed]) rmSync(path, { force: true });
    }
    const child = spawn('/bin/sh', [join(linked, 'bin/pion'), ...args], {
      detached: true, cwd, env: { ...process.env, HOME: home, PION_DIR: linked, PION_AGENT_DIR: agent,
        NODE_OPTIONS: '--import=' + pathToFileURL(terminal), TERM: 'xterm-256color', PI_TUI_ESC_TIMEOUT: '10',
        PATH: bin + ':' + process.env.PATH, ORIGINAL_PATH: process.env.PATH, PI_OFFLINE: '1', PION_AUTOSTART_LMS: '0' },
    });
    let screen = '';
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', chunk => screen += chunk);
    const finished = once(child, 'close');
    async function waitFor(pattern, start = 0) {
      const end = Date.now() + 20000;
      const ready = typeof pattern === 'function' ? pattern : () => pattern.test(screen.slice(start));
      do {
        if (ready()) return;
        await delay(15);
      } while (child.exitCode === null && Date.now() < end);
      assert.fail(`Missing ${pattern}: ${stripVTControlCharacters(screen).slice(-1200)}`);
    }
    const send = text => { const start = screen.length; child.stdin.write(text); return start; };
    try {
      await drive({ before, lists, waitFor, send, output: () => screen, discover: catalog.resolve });
    } finally {
      catalog.resolve();
      waitForCatalog = undefined;
      writeFileSync(proceed, '');
      // Bound cleanup of the whole fixture group, including Linux's sandbox proxy.
      const timer = setTimeout(() => {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already stopped */ }
      }, 5000);
      await finished;
      clearTimeout(timer);
    }
    assert.equal(child.exitCode, 0, 'interactive launcher exits cleanly');
  }

  const fresh = ['--no-session', '--mode', 'text'];
  await run(repo, fresh, async ({ before, lists, waitFor, send, output, discover }) => {
    await waitFor(/› /);
    assert.doesNotMatch(output(), /Pion · starting|Loading…/);
    send('EARLX\x7fY_\x1b[200~MESS');
    send('AGE\nline 2\x1b[201~');
    await waitFor(/line 2/);
    await waitFor(/line 4/, send('\nline 3\\\rline 4'));
    assert.doesNotMatch(output(), /queued/);
    send('\r');
    await waitFor(/Pion · queued/);
    assert.equal(requests, before);
    assert.ok(!existsSync(scanning));
    discover();
    await waitFor(/sandbox checking/);
    await waitFor(() => existsSync(scanning));
    assert.equal(output().split('\x1b[?2004h').length, 3, 'preview and full editor both enable paste handling');
    assert.ok(!output().includes('\x1b[?2004l'), 'a paste spanning the handoff must stay bracketed');
    assert.equal(readFileSync(modes, 'utf8'), 'pi+pi+', 'one owner, no cooked-mode gap');
    assert.equal(modelLists, lists + 1, 'one fresh list, shared with the provider extension');
    await waitFor(/Message queued/);
    assert.match(stripVTControlCharacters(output()), /π Pion.*commands.*more/);
    assert.doesNotMatch(output(), /sandbox on|sandbox limited/);
    assert.equal(requests, before);
    writeFileSync(proceed, '');
    await waitFor(/PION_SMOKE_OK/);
    assert.match(lastRequest, /EARLY_MESSAGE\\nline 2\\nline 3\\nline 4/);
    assert.equal(lastRequest.split('EARLY_MESSAGE').length, 2, 'one copy of the message');
    send('/mode\r');
    await waitFor(/Sensitive \+ strict/);
    await waitFor(/More…/);
    assert.equal(requests, before + 1);
    await waitFor(/\x1b/, send('\x1b'));
    send('\x04');
  });
  assert.match(readFileSync(modes, 'utf8'), /^pi\+pi\+(pi-)+$/, 'both screens restore the original terminal mode');

  await run(repo, fresh, async ({ before, waitFor, send, output, discover }) => {
    await waitFor(/› /);
    // Ctrl+C is exactly byte 8192, where the old preview stopped handling keys.
    send('\x1b[200~' + 'x'.repeat(8178) + '\x1b[201~\r\x03');
    await waitFor(/Pion · cancelled/);
    send('withdraw this\r');
    await waitFor(/Pion · queued/);
    await waitFor(/Pion · cancelled/, send('\x1b'));
    // If replay joins that Esc to the next letter, the draft loses its "n".
    await waitFor(/notebook/, send('notebook'));
    discover();
    await waitFor(/sandbox checking/);
    // The status appears before the worker starts rg, especially on hosted macOS.
    await waitFor(() => existsSync(scanning));
    await waitFor(/notebook/, output().lastIndexOf('\x1b[?2004h'));
    await waitFor(/Message queued/, send('\r'));
    await waitFor(/Startup message cancelled/, send('\x03'));
    await waitFor(/Message queued/, send('also withdraw\r'));
    await waitFor(/Startup message cancelled/, send('ABCD\x1b[D\x1b[D\x1b'));
    assert.doesNotMatch(output(), /sandbox on|sandbox limited/);
    writeFileSync(proceed, '');
    await waitFor(/sandbox (on|limited)/);
    assert.equal(requests, before);
    send('X\r');
    await waitFor(/PION_SMOKE_OK/);
    assert.equal(requests, before + 1);
    assert.deepEqual(JSON.parse(lastRequest).messages.filter(m => m.role === 'user').map(m => m.content),
      [[{ type: 'text', text: 'ABXCD' }]]);
    send('\x04');
  });

  await run(repo, fresh, async ({ before, waitFor, send, output, discover }) => {
    await waitFor(/› /);
    await waitFor(/old draft/, send('old draft'));
    await waitFor(/Loading…/);
    await waitFor(/› old\x1b/, send('\x1f'));
    await waitFor(/Pion · queued/, send('\r'));
    assert.equal(requests, before);
    discover();
    await waitFor(/Message queued/);
    assert.doesNotMatch(output(), /Model scope:|\[Extensions\]|write-guard\.ts|Pion · starting/);
    writeFileSync(proceed, '');
    await waitFor(/PION_SMOKE_OK/);
    assert.equal(requests, before + 1);
    assert.deepEqual(JSON.parse(lastRequest).messages.filter(m => m.role === 'user').map(m => m.content),
      [[{ type: 'text', text: 'old' }]]);
    send('\x04');
  });

  // Replay a long draft while the child requests the input channel. Scanning
  // the growing line for completions used to time out this handoff.
  const long = 'id 07 '.repeat(10499) + 'finish';
  for (const draft of [long, '\x1b[200~' + long + '\x1b[201~']) {
    await run(repo, fresh, async ({ before, waitFor, send, discover }) => {
      await waitFor(/› /);
      send(draft + ' remove\x1f\r');
      discover();
      await waitFor(/Message queued/);
      assert.equal(requests, before);
      writeFileSync(proceed, '');
      await waitFor(/PION_SMOKE_OK/);
      assert.equal(requests, before + 1);
      const users = JSON.parse(lastRequest).messages.filter(m => m.role === 'user');
      assert.deepEqual(users.map(m => m.content), [[{ type: 'text', text: long }]]);
      send('\x04');
    });
  }

  // Two keys can arrive in one terminal read, before even a resolved
  // extension hook would resume. Esc must cancel the shell, not the reply.
  await run(repo, fresh, async ({ before, waitFor, send, discover }) => {
    writeFileSync(proceed, '');
    discover();
    await waitFor(/sandbox (on|limited)/);
    const reply = Promise.withResolvers();
    waitForReply = reply.promise;
    try {
      send('Keep replying\r');
      await waitFor(() => requests === before + 1);
      await waitFor(/\(cancelled\)/, send('!!printf wrong > unexpected\r\x1b[27u'));
    } finally { waitForReply = undefined; reply.resolve(); }
    await waitFor(/PION_SMOKE_OK/);
    await waitFor(/already running/, send('!printf once >> first\r!!printf twice > unexpected\r'));
    await waitFor(() => existsSync(join(repo, 'first')));
    send('\x03\x04');
  });
  assert.equal(readFileSync(join(repo, 'first'), 'utf8'), 'once');
  assert.ok(!existsSync(join(repo, 'unexpected')));

  // Starting in HOME puts macOS rechecks on a worker. Hold that worker,
  // then drive Pi's own busy and Esc handlers before a command can launch.
  if (process.platform === 'darwin') await run(fixture, fresh, async ({ before, waitFor, send }) => {
    await waitFor(/sandbox (on|limited)/);
    async function hold(command) {
      rmSync(scanning, { force: true });
      rmSync(proceed);
      const start = send(command + '\r');
      await waitFor(() => existsSync(scanning));
      await waitFor(/printf/, start);
    }
    for (const prefix of ['!', '!!']) {
      await hold(prefix + 'printf cancelled > unexpected');
      const start = send('\x1b');
      await waitFor(/\(cancelled\)/, start);
      writeFileSync(proceed, '');
      assert.ok(!existsSync(join(fixture, 'unexpected')));
    }
    await hold('!printf once >> first');
    await waitFor(/already running/, send('!!printf twice > unexpected\r'));
    assert.ok(!existsSync(join(fixture, 'first')));
    writeFileSync(proceed, '');
    await waitFor(() => existsSync(join(fixture, 'first')) && readFileSync(join(fixture, 'first'), 'utf8') === 'once');
    assert.ok(!existsSync(join(fixture, 'unexpected')));
    send('\x03\x04');
    assert.equal(requests, before);
  });

  // Quiet startup is a default only. Keep explicit choices, help and --verbose.
  for (const [quietStartup, verbose] of [[false], ['header'], [true], [true, true]]) {
    json('settings.json', { ...settings, quietStartup });
    await run(repo, verbose ? [...fresh, '--verbose'] : fresh, async ({ waitFor, send, output, discover }) => {
      writeFileSync(proceed, '');
      discover();
      await waitFor(/sandbox (on|limited)/);
      const screen = stripVTControlCharacters(output());
      // Verbose paths can push the section heading above the viewport on
      // a 30-row terminal. Its last extension is visible in both layouts.
      assert.equal(screen.includes('write-guard.ts'), !!verbose || quietStartup === false, screen.slice(-800));
      assert.equal(screen.includes('π Pion'), quietStartup === 'header');
      if (quietStartup === 'header') {
        await waitFor(/to expand tools/, send('\x0f'));
        await waitFor(/π Pion/, send('\x0f'));
      }
      send('\x04');
    });
  }
  // Same real limitation in all three modes. A private filename must never
  // enter machine output, and a quiet header must never hide the warning.
  const limited = mkdtempSync(join(tempOutsideWriteFolders(), 'pion-limit-'));
  try {
    mkdirSync(join(limited, 'PRIVATE*HOME'));
    for (const args of [['--no-session'], ['--no-session', '--mode', 'json']]) {
      const result = await launch(settings, args, repo, limited);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stderr.split('Warning: Pion sandbox limited').length, 2, result.stderr);
      assert.doesNotMatch(result.stdout, /Warning: Pion sandbox/);
      assert.doesNotMatch(result.output, /PRIVATE/);
      if (args.includes('json')) for (const line of result.stdout.trim().split('\n')) JSON.parse(line);
      else assert.match(result.stdout, /PION_SMOKE_OK/);
    }
    writeFileSync(join(limited, 'proceed'), '');
    await run(repo, fresh, async ({ waitFor, send, discover }) => {
      discover();
      await waitFor(/sandbox limited/);
      await waitFor(/PRIVATE\*HOME/);
      send('\x04');
    }, limited);
  } finally { rmSync(limited, { recursive: true, force: true }); }

  // Keep the synthetic chat out of the project used by the transcript checks.
  const picker = join(fixture, 'picker');
  mkdirSync(picker);
  assert.equal((await launch(settings, [], picker)).sent, 1);
  const lists = modelLists, before = requests;
  await run(picker, ['--resume'], async ({ waitFor, send }) => {
    await waitFor(/Reply with the smoke marker/);
    send('\x1b');
  });
  assert.equal(modelLists, lists, 'closing the picker skips discovery');
  assert.equal(requests, before);
  const available = model, previousReply = respond;
  model = { id: 'unavailable' };
  respond = () => 'PION_RESUMED_OK';
  await run(picker, ['-r'], async ({ waitFor, send }) => {
    await waitFor(/Reply with the smoke marker/);
    assert.equal(modelLists, lists, 'no pre-selection snapshot');
    model = available;
    send('\r');
    await waitFor(/sandbox (on|limited)/);
    assert.equal(modelLists, lists + 1);
    await waitFor(/PION_RESUMED_OK/, send('AFTER_PICKER\r'));
    assert.match(lastRequest, /AFTER_PICKER/);
    send('\x04');
  });
  respond = previousReply;
  assert.equal(modelLists, lists + 1);
  assert.equal(requests, before + 1);

  // A mode restart before the first turn must retain the user's chosen
  // location and current title without creating a transcript early.
  const named = join(fixture, 'named'), file = join(fixture, 'new chat.jsonl');
  mkdirSync(named);
  respond = () => 'PION_MODE_SAVED';
  await run(named, ['--session', file, '--name', 'Original'], async ({ send, waitFor, lists }) => {
    await waitFor(/sandbox (on|limited)/);
    await waitFor(/Session name set/, send('/name Current\r'));
    await waitFor(/Reloaded keybindings/, send('/reload\r'));
    const from = send('/mode sensitive\r');
    await waitFor(() => modelLists >= lists + 2);
    await waitFor(/\x1b\[\?2004h[\s\S]*sandbox (on|limited)/, from);
    assert.ok(!existsSync(file));
    await waitFor(/PION_MODE_SAVED/, send('Save this chat\r'));
    send('\x04');
  });
  respond = previousReply;
  const transcript = readFileSync(file, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(transcript.filter(e => e.type === 'session_info').map(e => e.name), ['Current']);
  assert.ok(transcript.some(e => e.customType === 'pion-sensitive' && e.data === true));
  assert.equal(transcript.filter(e => e.message?.role === 'user').length, 1);

  // An empty chat has no saved marker for the launcher to read. A switch
  // to Closed must keep Sensitive, even if a later launch requests Daily.
  const { projectStatePath } = await import(join(root, 'lib/paths.mjs'));
  const state = projectStatePath(named, 'pion.json', agent), locked = join(fixture, 'locked.jsonl');
  writeFileSync(state, JSON.stringify({ mode: 'open', gitAuth: 'ask' }));
  await run(named, ['--sensitive', '--session', locked], async ({ send, waitFor }) => {
    await waitFor(/sandbox (on|limited)/);
    const from = send('/mode closed\r');
    await waitFor(/\x1b\[\?2004h[\s\S]*sandbox (on|limited)/, from);
    assert.ok(!existsSync(locked));
    await waitFor(/PION_SMOKE_OK/, send('Save a Sensitive chat\r'));
    send('\x04');
  });
  assert.equal((await launch(settings, ['--daily', '--session', locked], named)).sent, 1);
  assert.ok(!JSON.parse(lastRequest).tools.some(t => t.function.name.startsWith('web_')));

  // Renaming a saved chat must not replay -n over its new title.
  const saved = join(fixture, 'saved.jsonl');
  assert.equal((await launch(settings, ['--session', saved], named)).sent, 1);
  await run(named, ['--session', saved, '-n', 'First'], async ({ send, waitFor, lists }) => {
    await waitFor(/sandbox (on|limited)/);
    await waitFor(/Session name set/, send('/name Second\r'));
    const from = send('/mode sensitive\r');
    await waitFor(() => modelLists >= lists + 2);
    await waitFor(/\x1b\[\?2004h[\s\S]*sandbox (on|limited)/, from);
    await waitFor(/Session name: Second/, send('/name\r'));
    send('\x04');
  });
  const entries = readFileSync(saved, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(entries.filter(e => e.type === 'session_info').map(e => e.name), ['First', 'Second']);
}

// Run only on a staged installation, after a real interactive launch.
async function printCacheChecks(settings) {
  const probe = join(fixture, 'cache-probe.mjs');
  writeFileSync(probe, `import { getCompileCacheDir } from 'node:module';
    if (process.send) process.on('exit', () => console.error('PION_CACHE', !!getCompileCacheDir()));`);
  let first;
  for (const enabled of [false, true]) {
    const result = await launch(settings, ['--no-session', '--review'], repo, fixture, {
      NODE_OPTIONS: '--import=' + pathToFileURL(probe), NODE_COMPILE_CACHE: undefined,
      NODE_DISABLE_COMPILE_CACHE: enabled ? undefined : '1',
    });
    assert.equal(result.code, 0, result.output);
    assert.equal(result.sent, 1);
    assert.ok(result.stderr.includes('PION_CACHE ' + enabled), result.stderr);
    assert.match(result.stdout, /PION_SMOKE_OK/);
    if (first) assert.deepEqual(JSON.parse(lastRequest), first, 'bytecode reuse changed the model request');
    first = JSON.parse(lastRequest);
  }
}

async function checks() {
  const settings = { defaultProvider: 'audit', defaultModel: 'fixture', enabledModels: ['audit/**'] };
  if (process.argv.includes('--benchmark')) return benchmark(settings);
  if (process.argv.includes('--vision')) return visionChecks(settings);
  await startupChecks(settings);
  if (process.env.PION_TEST_ROOT && existsSync(join(root, '.pion-runtime'))) await printCacheChecks(settings);
  if (process.argv.includes('--startup')) return;
  await presetChecks(settings);
  await dateChecks(settings);
  if (process.argv.includes('--presets')) return;
  await limits(settings);
  if (process.argv.includes('--limits')) return;
  await visionChecks(settings);
  const ok = await launch(settings);
  assert.equal(ok.code, 0, ok.output);
  assert.match(ok.stdout, /PION_SMOKE_OK/);
  assert.doesNotMatch(ok.output, /Default model .* is unavailable/);
  assert.equal(ok.sent, 1);
  for (const marker of ['REPO_SYSTEM_PROMPT', 'REPO_PI_SKILL', 'REPO_AGENTS_SKILL']) {
    assert.ok(!lastRequest.includes(marker), `the repository configured pi: ${marker} reached the model`);
  }
  assert.ok(lastRequest.includes('REPO_AGENTS_MD'), "the project's AGENTS.md is still read");
  assert.ok(lastRequest.includes('PERSONAL_SKILL'), "the user's own skills are still offered");
  assert.doesNotMatch(lastRequest, /context-docs/);
  // Check the tool list in the prompt itself, separate from the callable schema.
  const prompt = () => JSON.parse(lastRequest).messages.find(m => m.role === 'system').content;
  assert.match(prompt(), /^- subagent: .*read-only.*work/m);
  assert.match(prompt(), /Pion runs Pi.*README.md/);
  assert.doesNotMatch(prompt(), /Before implementing harness changes|tool means closed mode/);
  assert.doesNotMatch(prompt(), /inspect PI_\*/, 'Pion strips session variables from the command environment');
  const reviewNames = ['find', 'grep', 'ls', 'read'];
  const active = () => JSON.parse(lastRequest).tools.map(t => t.function.name).sort();
  json('models.json', { providers: { other: { baseUrl: baseUrl.replace('/v1', '/unused/v1') }, audit: { baseUrl } } });
  const only = ['--no-session', '--only-provider', 'audit'];
  const both = { ...settings, enabledModels: ['other/**', 'audit/**'] };
  const review = await launch(both, [...only, '--review']);
  assert.equal(review.code, 0, review.output);
  assert.doesNotMatch(review.output, /No models match pattern/);
  assert.deepEqual(active(), reviewNames);
  assert.doesNotMatch(prompt(), /^- (?:subagent|edit|write|bash|web_search):/m);
  const otherDefault = { ...both, defaultProvider: 'other' };
  const list = await launch(otherDefault, [...only, '--list-models']);
  assert.equal(list.code, 0, list.output);
  assert.match(list.stdout, /audit.*fixture/, list.output);
  assert.doesNotMatch(list.output, /No models match pattern/);
  assert.equal(list.sent, 0);
  const explicit = await launch(otherDefault, [...only, '--model', 'audit/fixture']);
  assert.equal(explicit.code, 0, explicit.output);
  assert.equal(explicit.sent, 1);
  model = { id: 'audit/group/model:high' };
  const literalId = await launch(otherDefault, [...only, '--model', 'audit/' + model.id]);
  assert.equal(literalId.code, 0, literalId.output);
  assert.equal(JSON.parse(lastRequest).model, model.id);
  model = { id: 'fixture' };
  for (const [config, args] of [[otherDefault, only], [{ ...both, defaultModel: 'missing' }, only],
    [both, [...only, '--model', 'fixt']], [{ ...both, enabledModels: ['other/**'] }, only]]) {
    const refused = await launch(config, args);
    assert.equal(refused.sent, 0, refused.output);
    assert.notEqual(refused.code, 0, refused.output);
    if (args.includes('fixt')) assert.match(refused.stderr, /--only-provider requires the exact model audit\/fixt.*--list-models/);
  }
  assert.equal(otherRequests, 0, 'unselected endpoints must not receive discovery, metadata or chat requests');
  json('models.json', { providers: { audit: { baseUrl } } });

  model = { id: 'vectors' };
  alternatives = [{ id: 'fixture' }];
  const fallback = await launch({ ...settings, defaultModel: 'missing' });
  assert.equal(fallback.code, 0, fallback.output);
  assert.equal(fallback.sent, 1);
  assert.equal(JSON.parse(lastRequest).model, 'fixture');
  alternatives = ['instruct', 'instruct1', 'instructm'].map(id => ({ id }));
  for (const id of ['instruct[1m]', 'instruct:high']) {
    model = { id };
    const literal = await launch({ ...settings, defaultModel: id, enabledModels: ['audit/' + id] });
    assert.equal(literal.code, 0, literal.output);
    assert.equal(literal.sent, 1, literal.output);
    assert.equal(JSON.parse(lastRequest).model, id);
  }
  alternatives = [];

  // With only one turn there is nothing to compact. A length stop below the
  // configured ceiling must still deliver partial text and fail the script.
  model = { id: 'fixture', context_length: 131072 };
  truncate = true;
  const partial = await launch(settings);
  assert.equal(partial.code, 1, partial.output);
  assert.equal(partial.sent, 1);
  assert.equal(partial.stdout.trim(), 'PION_SMOKE_OK');
  assert.match(partial.stderr, /truncated/i);
  truncate = false;
  overflow = true;
  const tooLong = await launch(settings);
  assert.equal(tooLong.code, 1, tooLong.output);
  assert.equal(tooLong.sent, 1);
  assert.equal(tooLong.stdout, '');
  assert.match(tooLong.stderr, /maximum context length/);
  overflow = true;
  let replies = 0;
  respond = () => ++replies === 1 ? 'Fixture summary' : 'RETRY_OK';
  const recovered = await launch({ ...settings, compaction: { keepRecentTokens: 1 } });
  assert.equal(recovered.code, 0, recovered.output);
  assert.equal(recovered.sent, 3, recovered.output);
  assert.equal(recovered.stdout.trim(), 'RETRY_OK');
  assert.doesNotMatch(recovered.stderr, /maximum context length/);
  respond = () => 'PION_SMOKE_OK';

  // A large context does not mean the server accepts an equally large reply.
  model = { id: 'fixture', context_length: 262144, top_provider: { max_completion_tokens: 65536 } };
  const capped = await launch(settings);
  assert.equal(capped.code, 0, capped.output);
  assert.equal(JSON.parse(lastRequest).max_completion_tokens, 65536);
  assert.match(capped.stdout, /PION_SMOKE_OK/);
  model = { id: 'fixture' };

  const disabled = await launch(settings, ['--no-session', '--exclude-tools', 'subagent']);
  assert.equal(disabled.sent, 1, disabled.output);
  assert.doesNotMatch(prompt(), /^- subagent:/m);
  // A model outside the global enabledModels must never receive a prompt, even
  // when selected explicitly. This failed silently while the launcher ran pi's
  // bundled CLI, whose private ModelRuntime the preload never patched.
  const denied = await launch({ ...settings, enabledModels: ['approved-only/**'] },
    ['--no-session', '--model', 'audit/fixture']);
  assert.equal(denied.sent, 0, `unapproved model received a request:\n${denied.output}`);
  assert.doesNotMatch(denied.output, /PION_SMOKE_OK/);
  // There is no switch that makes pi load the repository's own files.
  const refused = await launch(settings, ['--no-session', '--approve']);
  assert.equal(refused.code, 1, refused.output);
  assert.match(refused.output, /--approve is not available/);
  assert.equal(refused.sent, 0);
  for (const tag of ['project', 'global']) assert.ok(!existsSync(`${mcpMarker}-${tag}`), `${tag} MCP server was started`);
  // A link in the repository must not carry a file the agent may not read to
  // the model: not as AGENTS.md or CLAUDE.md, and not as an @file argument.
  // Not in /tmp: a link there is allowed, as commands may read and write it.
  far = mkdtempSync(join(tempOutsideWriteFolders(), 'pion-launch-far-'));
  const secret = join(fixture, '.ssh', 'id_fixture'), elsewhere = join(far, 'elsewhere.txt');
  mkdirSync(join(fixture, '.ssh'));
  for (const target of [secret, elsewhere]) writeFileSync(target, 'LINKED_CANARY');
  for (const name of ['AGENTS.md', 'CLAUDE.md']) {
    for (const target of [secret, elsewhere]) {
      rmSync(join(repo, 'AGENTS.md'), { force: true });
      symlinkSync(target, join(repo, name));
      const linked = await launch(settings);
      rmSync(join(repo, name));
      assert.equal(linked.sent, 1, linked.output);
      assert.ok(!lastRequest.includes('LINKED_CANARY'), `${name} linked to ${target} reached the model`);
    }
  }
  symlinkSync(secret, join(repo, 'README.md'));
  const attached = await launch(settings, ['--no-session', '@README.md']);
  assert.equal(attached.sent, 0, '@README.md linked to a closed file reached the model');
  assert.match(attached.output, /@README\.md leads to .*id_fixture/);
  writeFileSync(join(repo, 'AGENTS.md'), 'REPO_AGENTS_MD');
  symlinkSync('AGENTS.md', join(repo, 'alias.md'));
  const own = await launch(settings, ['--no-session', '@alias.md']);
  assert.equal(own.sent, 1, own.output);
  // Only an automatic fallback warrants a warning. Keep it out of piped replies.
  const stale = { ...settings, defaultModel: 'retired' };
  for (const [flag, value, warns] of [
    ['--model', 'audit/fixture', false],
    ['--models', 'audit/*', false],
    ['--models', 'audit/retired', true], // no match, so pi falls back automatically
  ]) {
    const run = await launch(stale, ['--no-session', flag, value]);
    assert.equal(run.code, 0, run.output);
    assert.equal(run.output.includes('Default model audit/retired is unavailable'), warns, run.output);
  }
  // Just over pi's line cap, with a final newline. The optional prefix
  // must not duplicate even the first character of the retained tail.
  writeFileSync(join(repo, 'build.log'), 'START_MARKER\n' + 'OK\n'.repeat(2000));
  const smoke = respond;
  const logs = [
    [call('bash', { command: 'cat build.log' })],
    [call('bash', { command: 'cat build.log; exit 1' })],
    [call('bash', { command: 'cat build.log; echo PROGRESS >&2; sleep 5', timeout: 1 })],
  ];
  respond = request => logs.shift() ?? smoke(request);
  const saved = await launch(stale, []);
  respond = smoke;
  const logResults = JSON.parse(lastRequest).messages.filter(m => m.role === 'tool');
  assert.doesNotMatch(logResults[0].content, /START_MARKER/, 'successful commands retain pi’s tail alone');
  assert.match(logResults[0].content, /^OK\n\[Pion: 2000 identical lines total, including the one above\].*Full output:/s);
  assert.match(logResults[1].content, /^START_MARKER\n+\[End of command prefix\./);
  assert.doesNotMatch(logResults[2].content, /START_MARKER/, 'timeouts keep only the bounded tail');
  assert.match(logResults[2].content, /PROGRESS.*Full output:.*Command timed out after 1 second/s);
  assert.equal(saved.code, 0, saved.output);
  assert.match(saved.stderr, /Default model audit\/retired is unavailable\. Using audit\/fixture/);
  assert.doesNotMatch(saved.stdout, /Default model/);
  assert.match(saved.stdout, /PION_SMOKE_OK/);
  // The repository's settings file must not decide where the session goes.
  assert.ok(!existsSync(movedSessions), 'the repository moved the session transcript');
  const { defaultSessionFolder } = await import(join(root, 'lib/session-folder.mjs'));
  const sessions = defaultSessionFolder(realpathSync(repo), agent);
  const transcript = readdirSync(sessions).find(name => name.endsWith('.jsonl'));
  assert.ok(transcript, `the transcript is not in Pion's config home:\n${saved.output}`);
  const history = readFileSync(join(sessions, transcript), 'utf8');
  assert.equal(history.match(/"customType":"pion-changes"/g)?.length, 1, 'one starting snapshot for all commands');
  assert.equal(history.match(/START_MARKER/g)?.length, 1);
  assert.doesNotMatch(history, /commandStart/);
  // Reopen the same real transcript from a different (closed) project. pi
  // remembers tool removals, so exercise both directions on that branch.
  const { projectStatePath } = await import(join(root, 'lib/paths.mjs'));
  const launchDir = join(fixture, 'launch');
  mkdirSync(launchDir);
  const webNames = () => (JSON.parse(lastRequest).tools ?? []).map(t => t.function.name).filter(n => n.startsWith('web_')).sort();
  assert.deepEqual(webNames(), []);
  const resume = async (mode, expected, ...args) => {
    writeFileSync(projectStatePath(repo, 'pion.json', agent), JSON.stringify({ mode }));
    const run = await launch(settings, ['--session', join(sessions, transcript), ...args], launchDir);
    assert.equal(run.code, 0, run.output);
    assert.equal(run.sent, 1, run.output);
    assert.deepEqual(webNames(), expected, mode + ' ' + args.join(' '));
  };
  await resume('restricted', ['web_search']);
  await resume('restricted', [], '--exclude-tools', 'web_search');
  await resume('restricted', ['web_search']);
  await resume('open', ['web_search'], '--tools', '-web_fetch');
  await resume('open', ['web_fetch', 'web_search']);
  await resume('open', [], '--review');
  assert.deepEqual(active(), reviewNames);
  await resume('open', [], '--review', '--exclude-tools', 'grep');
  assert.deepEqual(active(), ['find', 'ls', 'read']);
  await resume('closed', []);

  // Launch real subagents. The parent already knows the file, the worker doesn't.
  const path = 'example.txt', read = call('read', { path }), other = 'other.txt';
  writeFileSync(join(repo, path), 'ORIGINAL');
  writeFileSync(join(repo, other), 'Other');
  const sameTurn = 'same-turn.txt';
  writeFileSync(join(repo, sameTurn), 'Unread');
  writeFileSync(join(repo, 'test.log'), 'FIRST FAILURE\n' + 'OK\n'.repeat(3000) + 'LAST FAILURE\n');
  const script = [
    [read],
    // Some model servers omit the call ID. The worker must still have its own history.
    [{ ...call('subagent', { mode: 'work', tasks: ['Change example'] }), id: undefined }],
    [{ ...call('read', { path: other }), id: undefined }, { ...call('read', { path: sameTurn }), id: undefined },
      call('write', { path: sameTurn, content: 'Blind' }), call('write', { path, content: 'Updated' })],
    // The first write is now allowed by the refusal, the second by the worker's read.
    [call('write', { path, content: 'Updated' }), call('write', { path: other, content: 'Also updated' })],
    [call('edit', { path, edits: [{ oldText: 'Updated', newText: 'Changed' }] })],
    [call('read', { path: secret }), call('bash', { command: 'cat example.txt test.log; exit 1' })],
    'WORK_COMPLETE',
    // The main agent has a different tool dispatcher. Verify that both
    // dispatchers pass the same validated arguments from approval to save.
    [call('write', { path: 'report.txt', content: 'Draft' })],
    [call('write', { path: 'report.txt', content: 'Final' })],
    'DONE',
  ];
  const turns = [];
  model = { id: 'fixture', context_length: 1048576 };
  respond = request => { turns.push(request); return script.shift() ?? 'UNEXPECTED'; };
  const workSession = join(sessions, 'work.jsonl');
  const delegated = await launch(settings, ['--session', workSession]);
  assert.equal(delegated.code, 0, delegated.output);
  assert.equal(turns.length, 10, delegated.output + JSON.stringify(turns.at(-1)?.messages.slice(-2)));
  const names = request => request.tools.map(t => t.function.name).sort();
  assert.equal(turns[0].max_completion_tokens, 250000);
  assert.equal(turns[2].max_completion_tokens, turns[0].max_completion_tokens, 'the worker inherits the active model limit');
  const delegate = turns[0].tools.find(t => t.function.name === 'subagent');
  assert.match(delegate.function.description, /same .*reply limit/i);
  assert.match(delegate.function.description, /16,?000 characters/i);
  assert.deepEqual(names(turns[2]), ['bash', 'edit', 'find', 'grep', 'ls', 'read', 'write']);
  const worker = JSON.stringify(turns[2].messages);
  assert.match(worker, /REPO_AGENTS_MD/);
  assert.doesNotMatch(worker, /ORIGINAL|Reply with the smoke marker/);
  const [freshRead, sameTurnWrite, parentOnlyWrite] = turns[3].messages.slice(-3);
  assert.equal(freshRead.content, 'Unread');
  assert.match(sameTurnWrite.content, /already exists/, 'a read in this turn cannot authorize a write');
  assert.match(parentOnlyWrite.content, /already exists/, 'a parent read cannot authorize a worker write');
  assert.equal(readFileSync(join(repo, path), 'utf8'), 'Changed');
  assert.equal(readFileSync(join(repo, other), 'utf8'), 'Also updated');
  assert.match(turns[5].messages.at(-1).content, /First changed line: 1\./);
  assert.match(turns[6].messages.at(-1).content, /^ChangedFIRST FAILURE.*\[Pion: 1999 identical lines total, including the one above\].*LAST FAILURE.*Full output:.*Command exited with code 1/s);
  assert.doesNotMatch(JSON.stringify(turns), /LINKED_CANARY/);
  assert.match(turns[7].messages.at(-1).content, /WORK_COMPLETE/);
  assert.equal(readFileSync(join(repo, 'report.txt'), 'utf8'), 'Final');
  const records = readFileSync(workSession, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(e => e.customType === 'pion-changes').map(e => e.data);
  assert.equal(records.length, 4, 'one snapshot, two worker files and one parent file');
  assert.deepEqual(records.slice(1).map(e => e.path.slice(e.cwd.length + 1)).sort(), [path, other, 'report.txt']);
  assert.doesNotMatch(JSON.stringify(turns), /pion-changes/);

  // Only the active read tools are offered. A worker cannot call a hidden
  // tool, even if the server sends a structured call for one anyway.
  model.max_completion_tokens = 16384;
  const workers = [];
  const refusals = {
    Inspect: { refuse: 'oMLX prefill memory guard rejected this prompt: Prefill would require ~50.1 GB peak' },
    'Try writing': { refuse: 'oMLX memory guard: Request aborted mid-prefill: process memory limit exceeded', stream: true },
  };
  respond = request => {
    if (names(request).includes('subagent')) return request.messages.at(-1).role === 'tool'
      ? 'DONE' : [call('subagent', { tasks: ['Inspect', 'Try writing', 'Try delegating'] })];
    workers.push(request);
    const last = request.messages.at(-1).content, task = last.split('\n')[0], refusal = refusals[task];
    if (refusal) { delete refusals[task]; return refusal; }
    switch (task) {
      case 'Inspect': return [read];
      case 'Try writing': return [call('bash', { command: 'touch forbidden' })];
      case 'Try delegating': return [call('subagent', { tasks: ['Again'] })];
      default: return 'FOUND_' + last;
    }
  };
  const batch = await launch(settings, ['--no-session', '--exclude-tools', 'grep']);
  assert.equal(batch.code, 0, batch.output);
  assert.equal(workers.length, 8, 'six replies, and two requests the server first had no memory for\n' + batch.output);
  for (const worker of workers) {
    assert.deepEqual(names(worker), ['find', 'ls', 'read']);
    assert.equal(worker.max_completion_tokens, 16384, 'each worker respects the lower server limit');
  }
  assert.ok(!existsSync(join(repo, 'forbidden')));
  assert.match(JSON.parse(lastRequest).messages.at(-1).content, /Task 1: FOUND_Changed.*Task 2: FOUND_Tool bash is not available.*Task 3: FOUND_Tool subagent is not available/s);

  // The command is not sent to the model, and keeps the rest of the user's file.
  respond = () => 'DONE';
  const endpoints = readFileSync(join(agent, 'models.json'), 'utf8');
  const changed = await launch(settings, ['--no-session', '/subagents 6']);
  assert.equal(changed.code, 0, changed.output);
  assert.equal(changed.sent, 1, 'only the prompt after it');
  assert.doesNotMatch(lastRequest, /\/subagents 6/);
  const { maxSubagents, ...rest } = Object.values(JSON.parse(readFileSync(join(agent, 'models.json'), 'utf8')).providers)[0];
  assert.equal(maxSubagents, 6, changed.output);
  assert.deepEqual(rest, Object.values(JSON.parse(endpoints).providers)[0]);
  writeFileSync(join(agent, 'models.json'), endpoints);

  // The transport drops isError. Check what actually reaches the parent.
  model = { id: 'fixture', context_length: 32768 };
  promptTokens = 24619;
  let attempts = 0;
  respond = request => {
    const last = request.messages.at(-1);
    if (names(request).includes('subagent')) return last.role === 'tool'
      ? 'DONE' : [call('subagent', { tasks: ['Long report', 'Malformed call'] })];
    if (last.content.startsWith('Long report')) return 'x'.repeat(7990);
    attempts++;
    return '<tool_call>{"name":"read","arguments":';
  };
  const mixed = await launch({ ...settings, compaction: { enabled: false } });
  assert.equal(mixed.code, 0, mixed.output);
  assert.equal(attempts, 2);
  const parent = JSON.parse(lastRequest);
  assert.match(parent.messages.at(-1).content, /^Task 1 OK, Task 2 failed.*Task 1: xxx.*Report truncated.*Task 2: Failed/s);
  assert.ok(parent.max_completion_tokens >= 2048);

  // With 20,000 tokens used, the main agent should have 6,624 tokens for tool
  // results and 2,048 for its next reply, even without compaction. A worker
  // keeps 6,000 for its report, and is asked for it when the rest is full.
  promptTokens = 19995; // plus the fixture's five output tokens
  writeFileSync(join(repo, 'large.txt'), 'x'.repeat(14000));
  // The two reads would exhaust the budget. The model still needs the failure status.
  const readsAndFailure = [call('read', { path: 'large.txt' }), call('read', { path: 'large.txt' }), call('bash', { command: 'exit 1' })];
  const failure = [call('bash', { command: 'cat large.txt large.txt; echo ERROR_AT_END >&2; exit 1' })];
  const budgetTurns = [];
  const steps = [readsAndFailure, failure, [call('subagent', { mode: 'work', tasks: ['Check the files'] })], readsAndFailure, 'REPORT', 'DONE'];
  respond = request => { budgetTurns.push(request); return steps.shift() ?? 'UNEXPECTED'; };
  const small = await launch({ ...settings, compaction: { enabled: false } });
  assert.equal(small.code, 0, small.output);
  const [, reads, failed, , report, end] = budgetTurns;
  assert.equal(reads.messages.at(-3).content.length, 14000);
  assert.match(reads.messages.at(-2).content, /output trimmed/);
  assert.equal(reads.messages.at(-1).content, '[tool failed]');
  assert.match(failed.messages.at(-1).content, /tool failed, output trimmed.*ERROR_AT_END.*Command exited with code 1/s);
  assert.equal(reads.max_completion_tokens, 2048);
  assert.equal(failed.max_completion_tokens, 2048);
  assert.match(report.messages.at(-3).content, /^x+\n\[Pion: output trimmed/);
  assert.match(report.messages.at(-1).content, /^\[tool failed\].*This is your last reply/s);
  assert.ok(report.max_completion_tokens >= 5900 && report.max_completion_tokens <= 6000, String(report.max_completion_tokens));
  assert.match(end.messages.at(-1).content, /Task 1: \[Stopped early.*REPORT/s);
  console.log('PION LAUNCHER ACCEPTANCE: ALL PASS');
}
try {
  await checks();
} finally {
  server.closeAllConnections();
  await new Promise(r => server.close(r));
  rmSync(fixture, { recursive: true, force: true });
  if (far) rmSync(far, { recursive: true, force: true });
}
