import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { diagnostics, formatDiagnostics, plainPiOnPath } from '../lib/doctor.mjs';
import { DEFAULT_CONTEXT_WINDOW } from '../lib/endpoints.mjs';
import { savedFile, setLocalPorts } from '../lib/exceptions.mjs';
import { applyMode } from '../lib/mode.mjs';
import { providerState } from '../lib/provider-state.mjs';

const root = resolve(import.meta.dirname, '..');
const fixture = mkdtempSync(join(tmpdir(), 'pion-doctor-'));
const agent = join(fixture, 'agent'); mkdirSync(agent);
after(() => rmSync(fixture, { recursive: true, force: true }));
process.env.PI_CODING_AGENT_DIR = agent;
writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers: {
  local: { baseUrl: 'https://user:PASSWORD@models.example/v1?token=TOKEN#fragment' },
  capped: { baseUrl: 'https://capped.example/v1', maxTokens: 32768, contextWindow: 150000, maxSubagents: 6, vision: ['vlm'] },
} }));
writeFileSync(join(agent, 'settings.json'), JSON.stringify({
  defaultProvider: 'local', defaultModel: 'org/model:oq6', enabledModels: ['local/**'],
}));

test('doctor shows provider discovery times and only suggests pinning for a single slow outlier', async () => {
  const saved = new Map(providerState.endpoints);
  try {
    providerState.endpoints.set('local', { status: 'available', models: 1, elapsedMs: 0 });
    providerState.endpoints.set('capped', { status: 'discovery timed out', models: 0, elapsedMs: 3001 });
    const report = await diagnostics(fixture);
    const text = formatDiagnostics(report);
    assert.match(text, /available \(1 model\) · 0 ms/);
    assert.match(text, /discovery timed out \(0 models\) · 3001 ms/);
    assert.match(text, /--only-provider NAME.*no fallback/);
    assert.doesNotMatch(formatDiagnostics({ ...report, onlyProvider: 'local' }), /--only-provider NAME/);
    for (const [first, second] of [[undefined, 2700], [10, 100], [2400, 2700]]) {
      providerState.endpoints.set('capped', { status: 'available', models: 2, elapsedMs: second });
      providerState.endpoints.set('local', first === undefined ? { status: 'skipped by --only-provider', models: 0 }
        : { status: 'available', models: 1, elapsedMs: first });
      const current = formatDiagnostics(await diagnostics(fixture));
      assert.doesNotMatch(current, /--only-provider NAME/);
      if (first === undefined) assert.doesNotMatch(current, /skipped.* ms/);
    }
  } finally { providerState.endpoints = saved; }
});

test('doctor is read-only, redacts endpoint credentials, and distinguishes configuration from live checks', async t => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('doctor must not contact endpoints'); };
  try {
    const report = await diagnostics(fixture);
    assert.equal(report.endpoints[0].url, 'https://models.example/v1');
    assert.match(report.sandbox, /not checked in this process/);
    assert.match(report.endpoints[0].discovery.status, /not checked in this process/);
    assert.deepEqual(report.sessionGrants, { domains: [], readPaths: [], writePaths: [], secretPaths: [] });
    const text = formatDiagnostics(report);
    assert.doesNotMatch(text, /Startup to sandbox ready/);
    const startup = { readyMs: 825, discoveryMs: 0, rulesMs: 57, sandboxMs: 90 };
    assert.match(formatDiagnostics({ ...report, startup }), /Startup to sandbox ready · 825 ms · models 0 ms · rules 57 ms · sandbox 90 ms/);
    assert.equal(report.defaultModel, 'local/org/model:oq6');
    assert.match(text, /^Default model: local\/org\/model:oq6$/m);
    assert.deepEqual(report.endpoints.map(e => e.vision), ['auto', ['vlm']]);
    assert.match(text, /Vision: auto/);
    assert.match(text, /Vision: only vlm/);
    assert.doesNotMatch(text, /Image input:/);
    for (const enabled of [true, false]) {
      const model = /** @type {any} */ ({ provider: 'local', id: 'm', input: enabled ? ['text', 'image'] : ['text'] });
      const live = await diagnostics(fixture, { model });
      assert.equal(live.activeVision, enabled);
      assert.ok(formatDiagnostics(live).includes('Image input: ' + (enabled ? 'enabled' : 'off') + ' for this model'));
    }
    assert.doesNotMatch(text, /Active model:|Fallback reason:/);
    assert.match(text, /^Pion .*Pi .*Node /);
    assert.match(text, /Model scope: local\/\*\*/);
    assert.match(text, /Check local in models.json.*without credentials/);
    assert.equal(report.modelIssues.length, 1);
    assert.equal(text.match(/startup discovery results/g)?.length, 1, 'one hint covers all unchecked endpoints');
    assert.match(text, /Command network: closed .*organization hosts only/);
    assert.equal(report.localPorts, false);
    assert.equal(report.protectHome, true);
    assert.equal(report.guardMode, 'prompt');
    assert.doesNotMatch(text, /Additional .* grants:|For this chat|Until restart:/);
    assert.match(formatDiagnostics({ ...report, extraReadGrants: ['/docs'],
      sessionGrants: { ...report.sessionGrants, readPaths: ['/docs'] } }), /Additional read grants: \/docs\nFor this chat, until you switch chats or restart Pion: 1 read/);
    // This settings file has neither setting: pi's own limits, and what to do.
    assert.match(text, /Idle timeout: pi's own limit \(5 min\) · Retries: 3 \(pi default\)\n  A long chat.*\n.*httpIdleTimeoutMs.*10800000.*restart Pion/);
    const withPions = formatDiagnostics({ ...report, requests: { silence: 10800000, retry: { enabled: true, maxRetries: 2 } } });
    assert.match(withPions, /Idle timeout: 3 hours · Retries: up to 2\nModel scope/);
    assert.match(formatDiagnostics({ ...report, requests: { silence: 3600000, retry: { maxRetries: 0 } } }), /60 min · Retries: off\nModel scope/);
    assert.match(formatDiagnostics({ ...report, requests: { silence: 'disabled', retry: { enabled: false } } }), /without limit · Retries: off\nModel scope/);
    assert.match(formatDiagnostics({ ...report, requests: { silence: 30000, retry: { maxRetries: 2 } } }), /0\.5 min · Retries: up to 2\n  A long chat.*\n.*httpIdleTimeoutMs/);
    // The longest reply per endpoint, and where it comes from.
    assert.deepEqual(report.endpoints.map(e => e.longestReply), [
      { tokens: 250000, source: 'default' }, { tokens: 32768, source: 'models.json' }]);
    assert.match(text, /Endpoint local: .*\n  Context window:[^\n]*\n  Longest reply: 250,000 tokens \(default cap, model may lower it\)/);
    assert.match(text, /Endpoint capped: .*\n  Context window:[^\n]*\n  Longest reply: 32,768 tokens \(maxTokens in models.json\)/);
    assert.match(text, /Longest reply: 250,000[^\n]*\n  Read-only subagents at once: 3 \(default\)/);
    assert.match(text, /Longest reply: 32,768[^\n]*\n  Read-only subagents at once: 6 \(maxSubagents in models.json\)/);
    assert.match(text, /Adjust concurrency with \/subagents <1-16> in a chat/);
    providerState.subagents.set('capped', { most: 6, source: 'models.json', lowered: 3 });
    t.after(() => providerState.subagents.clear());
    assert.match(formatDiagnostics(await diagnostics(fixture)), /Read-only subagents at once: 3 \(lowered from 6\)\n  The server ran out of memory\. Next session starts at 6 again\./);
    // A window nobody configured is the fallback, and only applies to models
    // whose endpoint reported no length of their own: say both, because an
    // unusably small window shows up as a crippled session and nothing else.
    assert.deepEqual(report.endpoints.map(e => e.contextWindow), [
      { tokens: DEFAULT_CONTEXT_WINDOW, source: 'default' }, { tokens: 150000, source: 'models.json' }]);
    assert.match(text, /  Context window: 150,000 tokens \(contextWindow in models.json\)/);
    assert.ok(text.includes(`Context window: ${DEFAULT_CONTEXT_WINDOW.toLocaleString('en-US')} tokens (fallback if unreported)`));
    assert.doesNotMatch(JSON.stringify(report), /PASSWORD|TOKEN|fragment/);
  } finally { globalThis.fetch = original; }
});

test('doctor reports stale grants once and leaves settings and other diagnostics intact', async t => {
  const project = join(fixture, 'stale'), good = join(fixture, 'valid'), bad = join(fixture, 'missing-grant');
  mkdirSync(project);
  mkdirSync(good);
  symlinkSync(join(fixture, 'unmounted'), bad);
  applyMode(project, 'closed');
  const path = savedFile(project, 'project');
  const config = JSON.parse(readFileSync(path, 'utf8'));
  config.filesystem.allowRead.push(bad, good);
  const before = JSON.stringify(config);
  writeFileSync(path, before);
  const { sandboxState } = await import('../lib/sandbox-state.mjs');
  sandboxState.allowances.writePaths.push(bad);
  t.after(() => { sandboxState.allowances.writePaths.pop(); });
  const report = await diagnostics(project);
  assert.deepEqual(report.unavailablePaths, [bad]);
  assert.ok(report.extraReadGrants.includes(realpathSync(good)));
  assert.ok(!report.extraReadGrants.includes(bad) && !report.extraWriteGrants.includes(bad));
  assert.deepEqual(report.sessionGrants.writePaths, [bad]);
  assert.equal(report.defaultModel, 'local/org/model:oq6');
  assert.ok(formatDiagnostics(report).includes('Unavailable paths: ' + bad));
  assert.equal(readFileSync(path, 'utf8'), before);
});

test('doctor shows a saved local port grant only where it applies', async () => {
  const project = join(fixture, 'ports');
  mkdirSync(project);
  applyMode(project, 'restricted');
  setLocalPorts(project, true);
  const report = await diagnostics(project);
  assert.equal(report.localPorts, process.platform === 'darwin');
  assert.equal(formatDiagnostics(report).includes('Local ports: allowed'), report.localPorts);
  applyMode(project, 'closed');
  assert.equal((await diagnostics(project)).localPorts, false);
});

test('doctor warns about a plain pi on the PATH, and not about other programs or Pion\'s own pi', async () => {
  const bins = join(fixture, 'bins');
  const cli = join(fixture, 'global', 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'cli.js');
  for (const dir of ['plain', 'other', 'own', 'empty']) mkdirSync(join(bins, dir), { recursive: true });
  mkdirSync(join(cli, '..'), { recursive: true });
  writeFileSync(cli, '#!/usr/bin/env node\n', { mode: 0o755 });
  symlinkSync(cli, join(bins, 'plain', 'pi'));
  writeFileSync(join(bins, 'other', 'pi'), '#!/bin/sh\necho 3.14\n', { mode: 0o755 });
  symlinkSync(join(root, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'cli.js'), join(bins, 'own', 'pi'));

  assert.equal(plainPiOnPath([join(bins, 'empty'), join(bins, 'plain')].join(delimiter)), join(bins, 'plain', 'pi'));
  assert.equal(plainPiOnPath(join(bins, 'other')), null, 'another program named pi is not the agent');
  assert.equal(plainPiOnPath(join(bins, 'own')), null, "Pion's own copy is never started by that name");
  assert.equal(plainPiOnPath(''), null);

  const report = await diagnostics(fixture);
  assert.match(formatDiagnostics({ ...report, plainPi: join(bins, 'plain', 'pi') }), /Warning: a plain pi is on your PATH \(.*plain\/pi\)\. It runs without Pion's sandbox/);
  assert.doesNotMatch(formatDiagnostics({ ...report, plainPi: null }), /plain pi/);
});

/** @param {string[]} args @param {string} [home] */
const runDoctor = (args, home = agent) => spawnSync('/bin/sh', [join(root, 'bin/pion'), ...args], {
  cwd: fixture, env: { ...process.env, PION_DIR: root, PION_AGENT_DIR: home }, encoding: 'utf8', timeout: 15000,
});

test('standalone doctor survives an unavailable default cache and reports the global image block', () => {
  const home = join(fixture, 'old-cache'), dir = join(home, 'agent');
  mkdirSync(dir, { recursive: true });
  symlinkSync(join(home, 'unmounted'), join(home, '.cache'));
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ images: { blockImages: true } }));
  const result = spawnSync('/bin/sh', [join(root, 'bin/pion'), 'doctor', '--json'], {
    cwd: fixture, env: { ...process.env, HOME: home, PION_DIR: root, PION_AGENT_DIR: dir }, encoding: 'utf8', timeout: 15000,
  });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.unavailablePaths, ['~/.cache']);
  assert.match(formatDiagnostics(report), /Image input: off globally/);
});

test('doctor reports invalid model configuration without quoting private file contents', () => {
  const dir = join(fixture, 'broken');
  mkdirSync(dir);
  const check = () => {
    const result = runDoctor(['doctor', '--json'], dir);
    assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE/);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).modelIssues;
  };
  writeFileSync(join(dir, 'models.json'), 'PRIVATE => bad json');
  writeFileSync(join(dir, 'settings.json'), '{ "PRIVATE"');
  assert.match(check().join(' '), /models.json.*invalid JSON.*settings.json/);
  writeFileSync(join(dir, 'models.json'), '{"providers":{"work":{"baseUrl":"https://work.example/v1"}}}');
  writeFileSync(join(dir, 'settings.json'), '{"enabledModels":[" "],"defaultProvider":"gone","defaultModel":"model"}');
  assert.match(check().join(' '), /enabledModels.*default provider is missing/);
  writeFileSync(join(dir, 'settings.json'), '{"enabledModels":["work/**"]}');
  assert.deepEqual(check(), []);
});

test('invalid policy stops startup with one repair hint and keeps doctor JSON usable', () => {
  const dir = join(fixture, 'invalid-policy');
  mkdirSync(dir);
  const policy = join(dir, 'policy.json');
  writeFileSync(policy, '{"PRIVATE":');
  const settings = join(dir, 'settings.json');
  writeFileSync(settings, '{"retry":{"enabled":false}}');
  const result = runDoctor(['doctor', '--json'], dir);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, '');
  const report = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(report), ['sandbox']);
  assert.match(report.sandbox, /unavailable: .*invalid .*policy\.json.*Repair/);
  assert.doesNotMatch(result.stdout, /PRIVATE/);
  for (const args of [['doctor'], []]) {
    const text = runDoctor(args, dir);
    assert.equal(text.status, 1);
    assert.equal(text.stdout, '');
    assert.match(text.stderr, /invalid .*policy\.json.*Repair/);
    assert.equal(text.stderr.trimEnd().split('\n').length, 1, text.stderr);
    assert.doesNotMatch(text.stderr, /PRIVATE|\n\s*at |Error:/);
  }
  assert.equal(readFileSync(settings, 'utf8'), '{"retry":{"enabled":false}}');
  writeFileSync(policy, '{}');
  assert.equal(runDoctor(['doctor', '--json'], dir).status, 0);
});

test('pion doctor defaults to text, forwards --json and rejects mistyped options', () => {
  const plain = runDoctor(['doctor']);
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /^Pion /);
  for (const command of ['doctor', '--doctor']) {
    const json = runDoctor([command, '--json']);
    assert.equal(json.status, 0, json.stderr);
    assert.equal(JSON.parse(json.stdout).endpoints[0].url, 'https://models.example/v1');
  }
  const invalid = runDoctor(['doctor', '--jsoon']);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Usage: pion doctor \[--json\]/);
});
