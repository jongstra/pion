// @ts-nocheck -- full launcher with a loopback-only model and disposable config.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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
let requests = 0;
const server = createServer((req, res) => {
  req.resume();
  if (req.url === '/v1/models') {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: 'fixture' }] }));
  } else if (req.url === '/v1/chat/completions') {
    requests++;
    res.setHeader('Content-Type', 'text/event-stream');
    for (const data of [
      { choices: [{ index: 0, delta: { role: 'assistant', content: 'PION_SMOKE_OK' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
    ]) res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', model: 'fixture', ...data })}\n\n`);
    res.end('data: [DONE]\n\n');
  } else { res.writeHead(404); res.end('{}'); }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
const json = (name, value) => writeFileSync(join(agent, name), JSON.stringify(value));
json('models.json', { providers: { audit: { baseUrl } } });
json('auth.json', { audit: { type: 'api_key', key: 'fake-fixture-key' } });
/** Run the real launcher once; returns exit code, combined output and new model requests. */
async function launch(settings, extraArgs = ['--no-session']) {
  json('settings.json', settings);
  const before = requests;
  const child = spawn('/bin/sh', [join(root, 'bin/pion'), '-p', ...extraArgs, 'Reply with the smoke marker'], {
    cwd: repo, env: { ...process.env, HOME: fixture, PION_DIR: root, PION_AGENT_DIR: agent,
      PION_AUTOSTART_LMS: '0', PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', d => output += d);
  child.stderr.on('data', d => output += d);
  const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
  const code = await new Promise((res, rej) => { child.on('error', rej); child.on('close', res); });
  clearTimeout(timer);
  return { code, output, sent: requests - before };
}
try {
  const ok = await launch({ defaultProvider: 'audit', defaultModel: 'fixture', enabledModels: ['audit/**'] });
  assert.equal(ok.code, 0, ok.output);
  assert.match(ok.output, /PION_SMOKE_OK/);
  assert.equal(ok.sent, 1);
  // A model outside the global enabledModels must never receive a prompt, even
  // when selected explicitly. This failed silently while the launcher ran pi's
  // bundled CLI, whose private ModelRuntime the preload never patched.
  const denied = await launch({ defaultProvider: 'audit', defaultModel: 'fixture', enabledModels: ['approved-only/**'] },
    ['--no-session', '--model', 'audit/fixture']);
  assert.equal(denied.sent, 0, `unapproved model received a request:\n${denied.output}`);
  assert.doesNotMatch(denied.output, /PION_SMOKE_OK/);
  const trusted = await launch({ defaultProvider: 'audit', defaultModel: 'fixture', enabledModels: ['audit/**'] }, ['--no-session', '--approve']);
  assert.equal(trusted.code, 0, trusted.output);
  for (const tag of ['project', 'global']) assert.ok(!existsSync(`${mcpMarker}-${tag}`), `${tag} MCP server was started`);
  // A saved session, in a repository pi was told not to trust.
  const saved = await launch({ defaultProvider: 'audit', defaultModel: 'fixture', enabledModels: ['audit/**'] }, ['--no-approve']);
  assert.equal(saved.code, 0, saved.output);
  assert.ok(!existsSync(movedSessions), 'the repository moved the session transcript');
  assert.ok(readdirSync(join(agent, 'sessions'), { recursive: true }).some(name => String(name).endsWith('.jsonl')),
    `the transcript is not in Pion's config home:\n${saved.output}`);
  console.log('PION LAUNCHER ACCEPTANCE: ALL PASS');
} finally {
  server.closeAllConnections();
  await new Promise(r => server.close(r));
  rmSync(fixture, { recursive: true, force: true });
}
