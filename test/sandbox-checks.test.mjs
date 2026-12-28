// Real extension hooks. The fixture records installed rules and runs no user commands.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { workspaceFixture } from './command-fixture.mjs';

const { home, cwd, sandboxState, runtime, loadCommands, skip } = await workspaceFixture('checks');
const { effectivePolicy } = await import('../lib/policy.mjs');
const { homeContent, promptPermission } = await import('../lib/permissions.mjs');
const { scanSandbox } = await import('../lib/sandbox-scan.mjs');
const { ctx, extension, start, notices, run } = await loadCommands();
const grants = sandboxState.allowances;
const rules = () => /** @type {ReturnType<typeof scanSandbox>['runtime']} */ (runtime()).filesystem;
const handler = (/** @type {string} */ name) => {
  const f = extension.handlers.get(name)?.[0];
  assert.ok(f);
  return f;
};
async function prepareShell(excludeFromContext = false) {
  const { operations } = /** @type {import('@earendil-works/pi-coding-agent').UserBashEventResult} */ (
    await handler('user_bash')({ command: 'true', excludeFromContext }, ctx));
  assert.ok(operations);
  return operations;
}
/** @param {boolean} [excludeFromContext] @param {AbortSignal} [signal] */
async function shell(excludeFromContext = false, signal) {
  const operations = await prepareShell(excludeFromContext);
  let output = '';
  const result = await operations.exec('true', cwd, { signal, onData(chunk) { output += chunk.toString(); } });
  return { ...result, output };
}
const bash = () => /** @type {Promise<import('@earendil-works/pi-coding-agent').ToolCallEventResult | undefined>} */ (
  handler('tool_call')({ toolName: 'bash', input: { command: 'true' } }, ctx));

test('whole-home warnings follow the scope of a grant, even with no other siblings', { skip }, async () => {
  const config = effectivePolicy(cwd);
  const summary = () => homeContent(config, grants, cwd);
  const session = /** @type {any} */ ({ events: { emit() {} } });
  const question = async (/** @type {'read'|'write'} */ kind, /** @type {string} */ path) => {
    let message = '';
    ctx.ui.select = (/** @type {string} */ text) => { message = text; return 'Abort'; };
    assert.equal((await promptPermission(session, ctx, kind, path, undefined, grants)).action, 'abort');
    return message;
  };
  assert.match(summary(), /^protected/);
  assert.match(await question('read', home), /covers your home folder/);
  const sibling = join(home, 'only');
  mkdirSync(sibling);
  assert.doesNotMatch(await question('read', sibling), /covers your home folder/);
  assert.doesNotMatch(await question('write', sibling), /covers your home folder/);
  assert.equal(grants.readPaths.length, 0);
  assert.equal(grants.writePaths.length, 0);
  grants.readPaths.push(home);
  try {
    assert.match(summary(), /read rule covers/);
    assert.match(await question('write', home), /covers your home folder.*change/);
  } finally { grants.readPaths.pop(); }
  const odd = join(home, 'private*file');
  writeFileSync(odd, '');
  try { assert.match(summary(), /^partially protected/); }
  finally { rmSync(odd); }
  const broad = scanSandbox(effectivePolicy(home), grants, home);
  assert.equal(broad.observed.home.scope, 'project');
  assert.match(broad.summary.notes.join(' '), /home folder.*change most files.*smaller project/);
});

test('!, !! and model shell calls apply fresh rules before execution and keep the original repositories', { skip }, async () => {
  await start();
  const initial = sandboxState.repositories;
  mkdirSync(join(cwd, 'later/.git'), { recursive: true });
  for (const index of [0, 1, 2]) {
    const sibling = join(home, String(index) + '-sibling');
    mkdirSync(sibling);
    assert.ok(!rules().denyRead.includes(sibling));
    if (index < 2) assert.equal((await shell(index === 1)).exitCode, 0);
    else assert.equal(await bash(), undefined);
    assert.ok(rules().denyRead.includes(sibling));
    assert.equal(sandboxState.repositories, initial);
  }
  const extra = join(home, '.extra');
  mkdirSync(extra);
  grants.writePaths.push(extra);
  try {
    assert.equal((await shell()).exitCode, 0);
    assert.ok(rules().allowWrite.includes(extra));
  } finally { grants.writePaths.pop(); }
  assert.equal(await bash(), undefined);
  assert.ok(!rules().allowWrite.includes(extra));
  const update = sandboxState.manager.updateConfig;
  sandboxState.manager.updateConfig = () => { throw new Error('test refresh failed'); };
  try {
    mkdirSync(join(home, 'Another'));
    const failed = await shell(true);
    assert.equal(failed.exitCode, 1);
    assert.match(failed.output, /test refresh failed/);
    assert.equal(sandboxState.ready, false);
    assert.equal(sandboxState.scanSummary, undefined);
    assert.equal((await bash())?.block, true);
  } finally { sandboxState.manager.updateConfig = update; }
  await run('sandbox-enable');
  assert.ok(sandboxState.ready);
});

test('a pending shell command cannot cross a cancellation or session switch', { skip }, async () => {
  await start();
  const op = await prepareShell();
  await assert.rejects(op.exec('true', cwd, {
    signal: AbortSignal.abort(new Error('interrupted')), onData() {},
  }), /interrupted/);
  await start();
  let output = '';
  const result = await op.exec('true', cwd, { onData(chunk) { output += chunk.toString(); } });
  assert.equal(result.exitCode, 1);
  assert.match(output, /session changed/);
});

// Only macOS pins folders before commands. Delay exactly one scan, then
// check cancellation and changed grants while the worker is in flight.
if (process.platform === 'darwin') test('one fresh scan per command, even when macOS switches to stricter fallback', { skip }, async () => {
  await start();
  const bin = join(home, '.bin'), log = join(home, '.calls');
  mkdirSync(bin);
  const rg = join(bin, 'rg'), prior = process.env.PATH;
  const scans = () => readFileSync(log, 'utf8').trim().split('\n').length;
  const script = (/** @type {string} */ body) =>
    writeFileSync(rg, `#!/bin/sh\nif [ "$2" = --files ]; then\n  echo run >> "$HOME/.calls"\n  ${body}\nfi\nexit 1\n`, { mode: 0o700 });
  process.env.PATH = bin + ':' + prior;
  try {
    // Hundreds of unreadable folders used to hide the fallback notice.
    // Emit one of them twice and include a direction mark in a sample.
    const folders = Array.from({ length: 623 }, (_, i) => i ? `folder-${i}` : '00-\u202eprivate');
    for (const dir of folders) mkdirSync(join(cwd, dir));
    const errors = [...folders, folders[0]].map(name => `rg: ./${name}: Operation not permitted (os error 1)`);
    writeFileSync(join(home, '.errors'), errors.join('\n') + '\n');
    script('/bin/cat "$HOME/.errors" >&2\n  exec /bin/sleep 5');
    notices.length = 0;
    assert.equal(await bash(), undefined);
    assert.equal(scans(), 1);
    assert.ok(rules().denyRead.some(path => path.endsWith('/tmp/**/.env')));
    assert.ok(rules().denyWrite.some(path => path.endsWith('/tmp/**/*.key')));
    assert.equal(sandboxState.limitations.length, 0);
    assert.equal(notices.length, 1);
    assert.match(notices[0], /^Secret scan timed out.*Extra \.env.*\n\nWrites blocked in 623 paths.*\/doctor.*$/);
    assert.doesNotMatch(notices[0], /folder-|private/);
    assert.equal(sandboxState.scanSummary?.examples.length, 3);
    assert.match(sandboxState.scanSummary?.examples[0] ?? '', /\\u\{202e\}private/);
    for (const dir of folders) assert.ok(rules().denyWrite.includes(join(cwd, dir)));
    script('/bin/sleep 0.2');
    const before = runtime();
    const abort = new AbortController();
    const cancelled = assert.rejects(shell(false, abort.signal), /test interrupted/);
    for (let i = 0; i < 300 && scans() < 2; i++) await delay(10);
    assert.equal(scans(), 2);
    abort.abort(new Error('test interrupted'));
    await cancelled;
    assert.equal(runtime(), before);
    const stale = bash();
    grants.readPaths.push(home);
    try { assert.match((await stale)?.reason ?? '', /settings changed/); }
    finally { grants.readPaths.pop(); }
    assert.equal(runtime(), before);
    assert.equal((await shell(true)).exitCode, 0);
    assert.equal(scans(), 4);
    assert.ok(!rules().denyRead.some(path => path.endsWith('/tmp/**/.env')));
    assert.equal(sandboxState.scanSummary?.notes.length, 0);
  } finally {
    process.env.PATH = prior;
    rmSync(rg, { force: true });
  }
});
