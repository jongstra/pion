// @ts-nocheck -- real pinned extension loading with fake OS initialization.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { commandFixture } from './command-fixture.mjs';

const { home, cwd, other, docs, agent, sandboxState, runtime, extension, applyMode, projectStatePath,
  ctx, asked, run, saved, skip, start } = await commandFixture();
const { removeException, setLocalPorts, userExceptions } = await import('../lib/exceptions.mjs');
const { classifyTarget } = await import('../lib/allow-target.mjs');

const answers = [];
ctx.ui.confirm = async (title, message) => { asked.push(`${title}\n${message}`); return true; };
ctx.ui.select = async (title, options) => {
  asked.push(`${title}\n${options.join('|')}`);
  const wanted = answers.shift();
  return options.find(option => option === wanted || (wanted instanceof RegExp && wanted.test(option))) ?? wanted;
};
const runWith = (picks, name, args) => { answers.length = 0; answers.push(...picks); return run(name, args); };
const log = join(agent, 'audit.log');
const revokes = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(entry => entry.event === 'revoke') : [];

afterEach(async () => {
  ctx.hasUI = true;
  answers.length = 0;
  const grants = userExceptions(cwd, sandboxState.allowances);
  if (!grants.length) return;
  for (const grant of grants) removeException(cwd, sandboxState.allowances, grant);
  await start();
});

test('a symlink swap during /allow cannot redirect a temporary or saved grant', { skip }, async t => {
  for (const [index, scope] of ['Allow for this session', 'Allow for this project', 'Allow for all projects'].entries()) {
    const path = join(home, 'Projects', 'pending-' + index);
    mkdirSync(path);
    const select = t.mock.method(ctx.ui, 'select', async title => {
      assert.ok(title.includes(path));
      rmSync(path, { recursive: true });
      symlinkSync(docs, path);
      return scope;
    });
    assert.match(await run('allow', 'write ' + path), /path changed during approval/);
    select.mock.restore();
    assert.ok(!userExceptions(cwd, sandboxState.allowances).some(g => g.value === path || g.value === docs));
  }
});

test('a target is a website or a path; what could be both is asked', () => {
  const kind = (text, existing = []) => classifyTarget(text, path => existing.includes(path));
  for (const [text, expected] of [
    ['example.com', { domain: 'example.com' }], ['EXAMPLE.com', { domain: 'example.com' }], ['*.example.com', { domain: '*.example.com' }], ['*', { domain: '*' }],
    ['localhost', { domain: 'localhost' }], ['localhost:8080', { domain: 'localhost' }], ['10.0.0.1', { domain: '10.0.0.1' }], ['[::1]', { domain: '[::1]' }],
    ['https://example.com/a?b=c', { domain: 'example.com' }], ['http://user@example.com:8080', { domain: 'example.com' }],
    ['~/Documents', { path: '~/Documents' }], ['/etc/hosts', { path: '/etc/hosts' }], ['../other', { path: '../other' }], ['.', { path: '.' }], ['.config', { path: '.config' }],
    ['"~/my docs"', { path: '~/my docs' }], ['~/my docs', { path: '~/my docs' }], ['src/app', { path: 'src/app' }], ['my file', { path: 'my file' }],
    ['src', { path: 'src' }], ['notes.md', { domain: 'notes.md' }],
    ['github.com/a/b', { domain: 'github.com', path: 'github.com/a/b' }],
    ['read ~/x', { path: '~/x', access: 'read' }], ['write ~/x y', { path: '~/x y', access: 'write' }], ['read notes.md', { path: 'notes.md', access: 'read' }], ['domain Example.com', { domain: 'example.com' }],
    ['"example.com"', { path: 'example.com' }], ['local', { local: true }], ['./local', { path: './local' }], ['./read x', { path: './read x' }],
  ]) assert.deepEqual(kind(text), expected, text);
  assert.deepEqual(kind('notes.md', ['notes.md']), { domain: 'notes.md', path: 'notes.md' }, 'a file with that name is there');
  assert.deepEqual(kind('localhost', ['localhost']), { domain: 'localhost', path: 'localhost' });
  for (const text of ['', '   ', 'read', 'write ', 'domain', 'https://', 'domain a b']) assert.equal(kind(text), undefined, text);
});

test('/allow asks for access and scope, and shows what it understood', { skip }, async () => {
  assert.match(await run('allow'), /nothing beyond/i);
  assert.match(await runWith(['Allow for this project'], 'allow', 'https://example.org/page'), /Allowed domain: example\.org/);
  assert.match(asked[0], /Allow domain: example\.org/);
  assert.ok(saved('network').allowedDomains.includes('example.org'));
  assert.match(await run('allow', 'example.org'), /already/);
  assert.equal(asked.length, 0);

  // Reading comes first, and no answer gives nothing.
  assert.match(await runWith([undefined], 'allow', '~/Projects/my docs'), /Nothing was changed/);
  assert.match(asked[0], /Abort\|Read only\|Read and change/);
  assert.ok(asked[0].includes('my␣docs'), 'the question names the real path');
  await runWith(['Read only', 'Allow for this session'], 'allow', `"${docs}"`);
  assert.deepEqual(sandboxState.allowances.readPaths, [docs]);
  assert.deepEqual(sandboxState.allowances.writePaths, []);
  assert.match(await runWith(['Read only'], 'allow', docs), /already/);
  assert.match(await run('allow', `read ${docs}`), /already/);
  // The kind may be named; then only the scope is asked.
  await runWith(['Allow for all projects'], 'allow', `write ${docs}`);
  assert.match(asked[0], /Allow write/);
  assert.match(await run('allow', docs), /already/);
  assert.match(await run('allow', 'src'), /already/, 'in the project');

  // A git repository: the hint, once it is writable.
  mkdirSync(join(other, '.git'), { recursive: true });
  assert.match(await runWith(['Read and change', 'Allow for this session'], 'allow', other), /\/project-add/);
  assert.match(await run('allow'), /read\s+.*my docs.*this session[\s\S]*write\s+.*my docs.*all projects/);

  // Both are possible: asked, and Abort gives nothing.
  writeFileSync(join(cwd, 'example.net'), 'x');
  assert.match(await runWith(['Abort'], 'allow', 'example.net'), /Nothing was changed/);
  assert.match(asked[0], /Website: example\.net\|Path: /);
  assert.match(await runWith([/^Path/], 'allow', 'example.net'), /already allowed/, 'the file lies in the project');
  await runWith([/^Website/, 'Allow for this session'], 'allow', 'example.net');
  assert.deepEqual(sandboxState.allowances.domains, ['example.net']);
});

test('/allow refuses what /sandbox-allow refuses', { skip }, async () => {
  for (const [args, why] of [['~/.ssh', /denied by policy/], ['write ~/.ssh/id_rsa', /denied by policy/], ['169.254.169.254', /cannot be allowed/], ['*', /\/mode open/], ['domain a b', /Usage/]]) {
    assert.match(await runWith(['Read only', 'Allow for this project'], 'allow', args), why, args);
    assert.ok(!asked.some(question => /Allow for this project/.test(question)), args);
  }
  await run('allow', '~/.ssh');
  assert.equal(asked.length, 0, 'a closed path is not asked about');
  const file = projectStatePath(cwd, 'sandbox.json'), before = readFileSync(file, 'utf8'), config = JSON.parse(before);
  config.network.deniedDomains.push('github.com');
  writeFileSync(file, JSON.stringify(config));
  assert.match(await run('allow', 'github.com'), /denied by policy/);
  writeFileSync(file, before);
  // Open mode's `*` covers public hosts only, so a name is still asked about.
  applyMode(cwd, 'open');
  await runWith(['Abort'], 'allow', 'intranet.example');
  assert.equal(asked.length, 1);
  applyMode(cwd, 'closed');
  assert.match(await run('allow', 'closed.example'), /closed mode/);
  applyMode(cwd, 'restricted');
  ctx.hasUI = false;
  assert.match(await run('allow', join(home, 'Projects')), /interactive/);
});

test('the long commands keep repeated spaces and strip matching quotes around a path', { skip }, async () => {
  const spaced = join(home, 'Projects/my  docs');
  await runWith(['Allow for this project'], 'sandbox-allow', `read ${docs}`);
  await runWith(['Allow for this project'], 'sandbox-allow', `read   "${spaced}"`);
  assert.match(asked.at(-1), /Remove with \/revoke and select/);
  assert.ok(saved().allowRead.includes(spaced));
  assert.match(await run('sandbox-revoke', `project read   '${spaced}'`), /Exception removed/);
  assert.ok(!saved().allowRead.includes(spaced) && saved().allowRead.includes(docs));
  assert.equal(revokes().at(-1).target, spaced);
  const before = revokes().length;
  assert.match(await run('sandbox-revoke', `project read ${spaced}`), /Nothing/);
  assert.ok(saved().allowRead.includes(docs), 'the single-space neighbor stays');
  assert.equal(revokes().length, before);
  await runWith(['Allow for this session'], 'sandbox-allow', `write ${spaced}`);
  assert.deepEqual(sandboxState.allowances.writePaths, [spaced]);
  assert.match(await run('revoke', `write "${spaced}"`), /Removed write/);
  assert.deepEqual(sandboxState.allowances.writePaths, []);
  await runWith(['Allow for this project'], 'allow', `read ${join(home, 'Projects/my␣docs')}`);
  assert.match(asked.at(-1), /Remove with \/revoke and select/);
});

test('/sandbox-revoke reports and audits only removals in the named scope', { skip }, async () => {
  await runWith(['Allow for all projects'], 'sandbox-allow', 'domain example.org');
  setLocalPorts(cwd, true);
  sandboxState.allowances.secretPaths = ['read:/x/a  b.pem', 'write:/x/a  b.pem', 'read:/x/a b.pem'];
  const before = revokes().length;
  for (const rule of ['project domain example.org', 'session domain example.org', 'session local', 'session secret /x/missing.pem']) {
    assert.match(await run('sandbox-revoke', rule), /Nothing/, rule);
  }
  assert.equal(revokes().length, before);
  for (const rule of ['global domain EXAMPLE.org', 'project local', 'session secret "/x/a  b.pem"']) {
    assert.doesNotMatch(await run('sandbox-revoke', rule), /Nothing/, rule);
    assert.match(await run('sandbox-revoke', rule), /Nothing/, rule);
  }
  assert.deepEqual(sandboxState.allowances.secretPaths, ['read:/x/a b.pem']);
  assert.equal(saved('network').allowLocalBinding, undefined);
  assert.deepEqual(revokes().slice(before).map(({ scope, kind }) => [scope, kind]), [['global', 'domain'], ['project', 'local'], ['session', 'secret']]);
  assert.match(await run('revoke', '"/x/A B.pem"'), /Nothing/);
  assert.match(await run('revoke', '"/x/a b.pem"'), /Removed secret/);
  assert.deepEqual(sandboxState.allowances.secretPaths, []);
});

test('/revoke cannot claim a grant taken back while the question was open', { skip }, async () => {
  await runWith(['Allow for this project'], 'allow', 'example.org');
  const before = revokes().length, select = ctx.ui.select;
  ctx.ui.select = async (_, options) => {
    removeException(cwd, sandboxState.allowances, { scope: 'project', kind: 'domain', value: 'example.org' });
    return options[1];
  };
  try { assert.match(await run('revoke'), /Nothing/); }
  finally { ctx.ui.select = select; }
  assert.equal(revokes().length, before);
});

test('revoking a stored name leaves a separate grant where a new link leads', { skip }, async () => {
  const link = join(home, 'Projects/replaced');
  for (const path of [link, docs]) await runWith(['Allow for this project'], 'sandbox-allow', `read ${path}`);
  symlinkSync(docs, link);
  assert.match(await run('sandbox-revoke', `project read ${link}`), /Exception removed/);
  assert.ok(!saved().allowRead.includes(link) && saved().allowRead.includes(docs));
});

test('a saved relative path takes precedence over its link target, even if the entry disappears during selection', { skip }, async () => {
  const file = projectStatePath(cwd, 'sandbox.json'), config = JSON.parse(readFileSync(file, 'utf8'));
  const relative = '../alias', absolute = join(cwd, relative);
  symlinkSync(docs, absolute);
  const save = (...paths) => writeFileSync(file, JSON.stringify({ ...config, filesystem: {
    ...config.filesystem, allowRead: [...config.filesystem.allowRead, ...paths],
  } }));
  save(docs, absolute, relative);
  assert.match(await run('sandbox-revoke', `project read ${relative}`), /Exception removed/);
  assert.ok(!saved().allowRead.includes(relative) && saved().allowRead.includes(absolute) && saved().allowRead.includes(docs));
  save(docs, relative);
  assert.match(await run('sandbox-revoke', `project read ${absolute}`), /Exception removed/);
  assert.ok(!saved().allowRead.includes(relative) && saved().allowRead.includes(docs));
  save(relative, docs);
  const before = revokes().length, select = ctx.ui.select;
  ctx.ui.select = async (_, options) => {
    save(docs);
    return options.find(option => option.includes(relative));
  };
  try { assert.match(await run('revoke', relative), /Nothing was removed/); }
  finally { ctx.ui.select = select; }
  assert.ok(saved().allowRead.includes(docs));
  assert.equal(revokes().length, before);
});

test('/revoke takes one exception back, by name or from a list', { skip }, async () => {
  const allowDocs = async (scope = 'Allow for this project') => {
    await runWith(['Allow for this session'], 'allow', `read ${docs}`);
    await runWith([scope], 'allow', `write ${docs}`);
  };
  await runWith(['Allow for this project'], 'allow', 'example.org');
  await allowDocs('Allow for all projects');
  ctx.hasUI = false;
  assert.match(await run('revoke'), /interactive/);
  ctx.hasUI = true;
  const completions = () => extension.commands.get('revoke').getArgumentCompletions('').map(item => item.value);
  assert.ok(completions().includes('example.org') && completions().includes(docs));
  assert.match(await run('revoke', 'EXAMPLE.org'), /Removed domain example\.org/);
  assert.equal(asked.length, 0, 'one match needs no question');
  assert.ok(!saved('network').allowedDomains.includes('example.org'));
  assert.match(await run('revoke', 'example.org'), /Nothing you allowed/);
  // Read for the session and write for all projects: which?
  assert.match(await runWith(['Abort'], 'revoke', docs), /Nothing was changed/);
  assert.equal(sandboxState.allowances.readPaths.length, 1);
  assert.match(await runWith([/read.*this session/], 'revoke', '../my docs'), /Removed read/);
  assert.deepEqual(sandboxState.allowances.readPaths, []);
  assert.ok(runtime().filesystem.allowWrite.includes(docs), 'the other one stays');
  await runWith([/write.*all projects/], 'revoke', '');
  assert.ok(!runtime().filesystem.allowWrite.includes(docs));
  assert.ok(!JSON.parse(readFileSync(join(agent, 'sandbox.json'), 'utf8')).filesystem.allowWrite.includes(docs));
  // The kind may be named.
  await allowDocs();
  assert.match(await run('revoke', `read ${docs}`), /Removed read/);
  assert.equal(asked.length, 0);
  assert.ok(saved('filesystem').allowWrite.includes(docs));
  await run('revoke', docs);
  // All of them at once.
  await allowDocs();
  await runWith(['All of them'], 'revoke', docs);
  assert.ok(!saved('filesystem').allowWrite.includes(docs) && sandboxState.allowances.readPaths.length === 0);
  // Ask-first files and local ports.
  sandboxState.allowances.secretPaths = ['read:/x/a.pem'];
  assert.ok(!completions().some(value => value.includes('a.pem')), 'completion offers no secret file');
  await runWith([/secret file.*a\.pem/], 'revoke', '');
  assert.deepEqual(sandboxState.allowances.secretPaths, []);
  sandboxState.allowances.localPorts = true;
  assert.match(await run('revoke', 'local'), /Removed local ports/);
  assert.equal(sandboxState.allowances.localPorts, false);
  setLocalPorts(cwd, true);
  assert.match(await run('revoke', 'local'), /Removed local ports/);
  assert.equal(saved('network').allowLocalBinding, undefined);
  // An added folder goes off its list, for good.
  await run('project-add', docs);
  assert.match(await run('allow'), /my docs.*added folder/);
  await run('revoke', docs);
  assert.match(await run('project-add'), /No folders added/);
  await runWith(['Allow for this project'], 'allow', `read ${docs}`);
  assert.match(await run('project-add'), /No folders added/);
  await run('revoke', docs);
  // The base rules are not exceptions.
  assert.ok(!completions().some(value => ['.', '/tmp', 'github.com'].includes(value)));
  assert.match(await run('revoke', '/tmp'), /Nothing you allowed/);
});

test('both revoke commands recognize grants even after a link replaces the original path', { skip }, async () => {
  for (const [name, target] of [['live', docs], ['dangling', join(home, 'missing')]]) {
    const path = join(home, 'Projects', name);
    mkdirSync(path);
    await runWith(['Allow for this project'], 'allow', `write ${path}`);
    assert.ok(saved().allowWrite.includes(path));
    sandboxState.allowances.writePaths.push(path);
    rmSync(path, { recursive: true });
    symlinkSync(target, path);
    assert.match(await run('sandbox-revoke', `session write ${path}`), /Exception removed/);
    assert.ok(!sandboxState.allowances.writePaths.includes(path));
    assert.ok(saved().allowWrite.includes(path));
    if (name === 'dangling') {
      assert.match(await run('sandbox-revoke', `project write ${path}`), /Exception removed/);
      sandboxState.allowances.writePaths.push(path);
    }
    assert.match(await run('revoke', path), /Removed write/);
    assert.ok(!sandboxState.allowances.writePaths.includes(path));
    assert.ok(!saved().allowWrite.includes(path));
  }
});

test('nothing is saved into a profile that does not parse: the grant is refused, and the file named', { skip }, async () => {
  const file = projectStatePath(cwd, 'sandbox.json'), before = readFileSync(file, 'utf8'), broken = before.replace(/\}\s*$/, ',}');
  writeFileSync(file, broken);
  try {
    assert.match(await runWith(['Allow for this project'], 'allow', 'broken.example'), /sandbox\.json does not parse, so nothing was saved to it/);
    // Local ports can only be granted on macOS: elsewhere the refusal comes before the question.
    assert.match(await runWith(['Allow for this project'], 'allow', 'local'), process.platform === 'darwin' ? /sandbox\.json does not parse/ : /cannot be granted on this platform/);
    assert.equal(readFileSync(file, 'utf8'), broken, 'as it was left');
    assert.ok(!sandboxState.allowances.domains.includes('broken.example') && !sandboxState.allowances.localPorts, 'nor for the session instead');
  } finally { writeFileSync(file, before); }
});
