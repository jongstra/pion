// @ts-nocheck -- full launcher with a loopback-only model and disposable config.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
const root = resolve(process.env.PION_TEST_ROOT || join(import.meta.dirname, '..'));
const fixture = mkdtempSync(join(tmpdir(), 'pion-launch-'));
const agent = join(fixture, 'agent[1]?'), repo = join(fixture, 'repo[1]?');
mkdirSync(agent); mkdirSync(repo);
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
json('settings.json', { defaultProvider: 'audit', defaultModel: 'fixture', enabledModels: ['audit/**'] });
json('auth.json', { audit: { type: 'api_key', key: 'fake-fixture-key' } });
try {
  const child = spawn('/bin/sh', [join(root, 'bin/pion'), '-p', '--no-session', 'Reply with the smoke marker'], {
    cwd: repo, env: { ...process.env, HOME: fixture, PION_DIR: root, PION_AGENT_DIR: agent,
      PION_AUTOSTART_LMS: '0', PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', d => output += d);
  child.stderr.on('data', d => output += d);
  const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
  const code = await new Promise((res, rej) => { child.on('error', rej); child.on('close', res); });
  clearTimeout(timer);
  assert.equal(code, 0, output);
  assert.match(output, /PION_SMOKE_OK/);
  assert.equal(requests, 1);
  console.log('PION LAUNCHER ACCEPTANCE: ALL PASS');
} finally {
  server.closeAllConnections();
  await new Promise(r => server.close(r));
  rmSync(fixture, { recursive: true, force: true });
}
