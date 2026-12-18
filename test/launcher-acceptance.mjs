// @ts-nocheck -- full launcher with a loopback-only model and disposable config.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, symlinkSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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
writeFileSync(join(repo, 'AGENTS.md'), 'REPO_AGENTS_MD');
let far = '';
let requests = 0, lastRequest = '';
const server = createServer((req, res) => {
  let body = '';
  req.on('data', chunk => { body += chunk; });
  if (req.url === '/v1/chat/completions') req.on('end', () => { lastRequest = body; });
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
  let stdout = '', stderr = '';
  child.stdout.on('data', d => stdout += d);
  child.stderr.on('data', d => stderr += d);
  const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
  const code = await new Promise((res, rej) => { child.on('error', rej); child.on('close', res); });
  clearTimeout(timer);
  return { code, stdout, stderr, output: stdout + stderr, sent: requests - before };
}
try {
  const settings = { defaultProvider: 'audit', defaultModel: 'fixture', enabledModels: ['audit/**'] };
  const ok = await launch(settings);
  assert.equal(ok.code, 0, ok.output);
  assert.match(ok.stdout, /PION_SMOKE_OK/);
  assert.doesNotMatch(ok.output, /Default model .* is unavailable/);
  assert.equal(ok.sent, 1);
  for (const marker of ['REPO_SYSTEM_PROMPT', 'REPO_PI_SKILL', 'REPO_AGENTS_SKILL']) {
    assert.ok(!lastRequest.includes(marker), `the repository configured pi: ${marker} reached the model`);
  }
  assert.ok(lastRequest.includes('REPO_AGENTS_MD'), "the project's AGENTS.md is still read");
  assert.ok(lastRequest.includes('context-docs'), "Pion's own bundled skill is still offered");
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
  const saved = await launch(stale, []);
  assert.equal(saved.code, 0, saved.output);
  assert.match(saved.stderr, /Default model audit\/retired is unavailable\. Using audit\/fixture/);
  assert.doesNotMatch(saved.stdout, /Default model/);
  assert.match(saved.stdout, /PION_SMOKE_OK/);
  // The repository's settings file must not decide where the session goes.
  assert.ok(!existsSync(movedSessions), 'the repository moved the session transcript');
  assert.ok(readdirSync(join(agent, 'sessions'), { recursive: true }).some(name => String(name).endsWith('.jsonl')),
    `the transcript is not in Pion's config home:\n${saved.output}`);
  console.log('PION LAUNCHER ACCEPTANCE: ALL PASS');
} finally {
  server.closeAllConnections();
  await new Promise(r => server.close(r));
  rmSync(fixture, { recursive: true, force: true });
  if (far) rmSync(far, { recursive: true, force: true });
}
