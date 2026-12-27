import { endLaunch } from '../lib/live-network.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { commandFixture } from './command-fixture.mjs';

const { cwd, home, agent, applyMode, projectStatePath, run, asked, sandboxState, other, skip, loaded, ctx, extension } = await commandFixture('closed');
const { audit, recentRefusals } = await import('../lib/audit.mjs');
const { addException, saveGrant, secretKey } = await import('../lib/exceptions.mjs');
const { permissionOverview } = await import('../lib/permission-overview.mjs');
const { diagnostics, formatDiagnostics } = await import('../lib/doctor.mjs');

test('a path preview follows the file tools without asking, auditing, or changing access', { skip }, async () => {
  const all = ['read', 'edit', 'write'];
  loaded.runtime.getActiveTools = () => all;
  const before = structuredClone(sandboxState.allowances), refusals = recentRefusals(cwd);
  const inspect = (/** @type {string} */ path) => run('permissions', path);
  assert.match(await inspect('"new file.js"'), /read +allowed .*new file.js\nedit +allowed .*\nwrite +allowed/);
  assert.match(await inspect('~/notes.txt'), /read +needs a read grant.*\nedit +needs a write grant/);
  assert.match(await inspect('cert.pem'), /read +asks first .*sensitive file.*\nedit +denied/);
  assert.match(await inspect('.git/config'), /write +denied .*git hooks/);
  writeFileSync(join(cwd, '.env'), 'NEVER_PRINT');
  symlinkSync('.env', join(cwd, 'alias'));
  const refused = await inspect('alias');
  assert.match(refused, /read +denied .+\.env.+policy/);
  assert.doesNotMatch(refused, /NEVER_PRINT/);
  assert.doesNotMatch(await inspect('file\nFOO\x1b[2J'), /\nFOO|\x1b/);
  assert.match(await inspect('file://remote/not-local'), /cannot safely resolve/);
  assert.match(await inspect('""'), /Usage/);
  loaded.runtime.getActiveTools = () => ['read'];
  assert.match(await inspect('script'), /read +allowed.*\nedit +disabled.*\nwrite +disabled/);
  assert.deepEqual(asked, []);
  assert.deepEqual(sandboxState.allowances, before);
  assert.deepEqual(recentRefusals(cwd), refusals);
});

test('limited protection stays visible across refreshes and clears when the problem goes away', { skip }, async () => {
  /** @type {string[]} */ const status = [];
  ctx.ui.setStatus = (/** @type {string} */ name, /** @type {string} */ text) => { if (name === 'sandbox') status.push(text); };
  const check = async () => {
    for (const handle of extension.handlers.get('tool_call') ?? []) await handle(/** @type {any} */ ({ toolName: 'read' }), ctx);
  };
  const path = join(home, 'cannot*name\nFORGED');
  writeFileSync(path, 'HIDDEN_CONTENT');
  try {
    await check();
    assert.match(status.at(-1) ?? '', /sandbox limited/);
    assert.equal(sandboxState.ready, true);
    assert.match(await run('sandbox-enable'), /Sandbox limited/);
    assert.match(await run('permissions'), /Sandbox limited/);
    assert.match(await run('sandbox'), /Sandbox limited/);
    const report = await diagnostics(cwd);
    assert.match(report.sandbox, /limited/);
    assert.match(formatDiagnostics(report), /cannot\*name.*stays readable/);
    assert.doesNotMatch(formatDiagnostics(report), /\nFORGED|HIDDEN_CONTENT/);
  } finally { unlinkSync(path); }
  await check();
  assert.equal(status.at(-1), 'sandbox on');
  assert.deepEqual((await diagnostics(cwd)).sandboxLimitations, []);
});

test('permissions makes no changes, shows scope and separates grants from current access', { skip }, async () => {
  const session = sandboxState.allowances;
  addException(cwd, session, { scope: 'session', kind: 'domain', value: 'extra.example' });
  addException(cwd, session, { scope: 'session', kind: 'local', value: 'local' });
  addException(cwd, session, { scope: 'session', kind: 'secret', value: secretKey('read', join(cwd, 'app.pem')) });
  saveGrant(cwd, 'project', 'domain', 'project.example');
  saveGrant(cwd, 'global', 'read', other);
  const global = join(agent, 'sandbox.json'), config = JSON.parse(readFileSync(global, 'utf8'));
  config.filesystem.allowRead.push('~/.context');
  config.network.deniedDomains.push('project.example');
  writeFileSync(global, JSON.stringify(config));
  const snapshot = () => [readFileSync(global), readFileSync(projectStatePath(cwd, 'sandbox.json')), structuredClone(session)];
  const before = snapshot();
  const closed = await run('permissions');
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(asked, []);
  assert.match(closed, /Project +read and change/);
  assert.match(closed, /Home +protected/);
  assert.match(closed, /Network +closed · no hosts/);
  assert.match(closed, /extra.example \(this session, suspended\)/);
  assert.match(closed, /project.example \(this project, denied by policy\)/);
  assert.match(closed, /secret file read .*app.pem/);
  assert.match(closed, /other \(all projects\)/);
  assert.doesNotMatch(closed, /~\/.context|allowed for this session/);
  assert.match(closed, /No refusals recorded/);
  endLaunch(); // simulate an approved switch from Closed
  applyMode(cwd, 'restricted');
  const restricted = await run('permissions');
  assert.match(restricted, /Network +restricted/);
  assert.doesNotMatch(restricted, /suspended/);
  assert.match(restricted, process.platform === 'darwin' ? /Local ports +allowed for this session/ : /Local ports +isolated/);
  assert.match(permissionOverview(cwd, session, false), /Sandbox unavailable.*blocked/);
});

test('refusals are recent, distinct, project specific and safe to show in the terminal', { skip }, async () => {
  const deny = (/** @type {string} */ name) => audit(cwd, 'deny', { tool: 'read', target: name, reason: 'protected file' });
  for (const name of ['oldest', 'first', 'second', 'third', 'first']) deny(name);
  audit(other, 'deny', { tool: 'read', target: 'OTHER_PROJECT' });
  audit(cwd, 'grant', { target: 'NOT_A_REFUSAL' });
  assert.deepEqual(recentRefusals(cwd).map(item => item.target), ['first', 'third', 'second']);
  audit(cwd, 'deny', { tool: 'bash', reason: 'refused\nFORGED\u001b[2J\u202e', command: undefined });
  const result = await run('permissions');
  assert.match(result, /bash — refused\\nFORGED/);
  assert.match(result, /first.*third/s);
  assert.doesNotMatch(result, /oldest|second|OTHER_PROJECT|NOT_A_REFUSAL|\nFORGED|[\x1b\u202e]/);
  assert.equal(asked.length, 0);
});

test('many exceptions stay discoverable without filling the whole screen', { skip }, async () => {
  for (let i = 0; i < 50; i++) addException(cwd, sandboxState.allowances,
    { scope: 'session', kind: 'domain', value: `example-${i}.test` });
  const overview = await run('permissions');
  assert.match(overview, /more in \/allow/);
  assert.doesNotMatch(overview, /example-49.test/);
  assert.match(await run('allow'), /example-49.test/);
});

test('strict secrets cover the shell and granted folders without persisting new denials', { skip }, async () => {
  const { effectivePolicy } = await import('../lib/policy.mjs');
  const { buildRuntimeConfig } = await import('../lib/sandbox-policy.mjs');
  const { ASK_FIRST_PATTERNS } = await import('../lib/guard.mjs');
  const { authorizeFile } = await import('../lib/authorize.mjs');
  const saved = join(agent, 'sandbox.json'), before = readFileSync(saved);
  const session = { domains: [], readPaths: [other], writePaths: [], secretPaths: [secretKey('read', join(cwd, 'test.pem'))] };
  assert.equal(authorizeFile('read', 'test.pem', cwd, effectivePolicy(cwd), session).verdict, 'allow');
  process.env.PION_STRICT_SECRETS = '1';
  try {
    const config = effectivePolicy(cwd);
    for (const pattern of ASK_FIRST_PATTERNS) assert.ok(config.filesystem.denyRead.includes(pattern), pattern);
    assert.equal(authorizeFile('read', 'test.pem', cwd, config, session).verdict, 'deny');
    assert.equal(authorizeFile('read', '~/.npmrc', cwd, config, session).verdict, 'deny');
    assert.equal(authorizeFile('read', '.env.sample', cwd, config, session).verdict, 'allow');
    for (const platform of /** @type {const} */ (['linux', 'darwin'])) {
      for (const grants of [session, { ...session, readPaths: [], writePaths: [other] }]) {
        const { denyRead } = buildRuntimeConfig(config, grants, cwd, { platform }).filesystem;
        assert.ok(denyRead.includes(join(home, '.npmrc')));
        for (const dir of [cwd, other]) assert.ok(denyRead.includes(join(dir, '**/*.pem')), dir);
      }
    }
    assert.match(await run('permissions'), /strict secrets/);
    assert.equal((await diagnostics(cwd)).strictSecrets, true);
  } finally { delete process.env.PION_STRICT_SECRETS; }
  assert.deepEqual(readFileSync(saved), before);
  assert.equal(authorizeFile('read', 'test.pem', cwd, effectivePolicy(cwd), session).verdict, 'allow');
});
