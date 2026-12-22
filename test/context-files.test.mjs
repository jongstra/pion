// A repository's AGENTS.md goes to the model before any tool call, and pi reads
// it with the user's rights. A link there must not reach what the read tool may not.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { constants, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { noClosedHome, tempOutsideWriteFolders } from './home-fixture.mjs';
import { projectStatePath } from '../lib/paths.mjs';

// In a temp write folder the agent may read everything, so nothing counts as outside.
const skip = noClosedHome();
const temp = realpathSync(mkdtempSync(join(tempOutsideWriteFolders(), 'pion-context-')));
after(() => rmSync(temp, { recursive: true, force: true }));
const parent = join(temp, 'work'), cwd = join(parent, 'repo'), agent = join(temp, 'agent'), outside = join(temp, 'outside');
for (const dir of [cwd, agent, outside]) mkdirSync(dir, { recursive: true });
process.env.PI_CODING_AGENT_DIR = agent;
writeFileSync(join(outside, 'secret'), 'SECRET_CANARY\n');
writeFileSync(join(agent, 'AGENTS.md'), 'global instructions\n');
writeFileSync(join(parent, 'AGENTS.md'), 'instructions for all my work\n');

const { DefaultResourceLoader, SettingsManager, loadProjectContextFiles } = await import('@earendil-works/pi-coding-agent');
const { contextPolicy, enforceContextPolicy, linkRefusal } = await import('../lib/context-files.mjs');
const { openRealPath } = await import('../lib/paths.mjs');
const load = () => contextPolicy(loadProjectContextFiles({ cwd, agentDir: agent }), cwd, agent);
const text = (/** @type {{files: {content: string}[]}} */ result) => result.files.map(file => file.content).join('');
/** Put one thing at AGENTS.md for one test. @param {() => void} make @param {() => void} body */
const withAgents = (make, body) => { make(); try { body(); } finally { rmSync(join(cwd, 'AGENTS.md'), { recursive: true, force: true }); } };
const link = (/** @type {string} */ target) => () => symlinkSync(target, join(cwd, 'AGENTS.md'));

test('ordinary files load: the global one, a parent folder\'s and the project\'s', () => {
  withAgents(() => writeFileSync(join(cwd, 'AGENTS.md'), '\uFEFFproject instructions\n'), () => {
    const result = load();
    assert.equal(text(result), 'global instructions\ninstructions for all my work\nproject instructions\n');
    assert.deepEqual(result.refused, []);
  });
});

test('a link inside the project loads, such as CLAUDE.md to AGENTS.md', () => {
  mkdirSync(join(cwd, 'docs'), { recursive: true });
  writeFileSync(join(cwd, 'docs', 'agents.md'), 'linked instructions\n');
  withAgents(link('docs/agents.md'), () => assert.match(text(load()), /linked instructions/));
});

test('a project link cannot displace the parent instructions pi would load separately', { skip }, () => {
  const project = join(parent, 'team', 'app');
  mkdirSync(join(project, '.git'), { recursive: true });
  writeFileSync(join(parent, 'team', 'AGENTS.md'), 'team rules\n');
  const read = () => contextPolicy(loadProjectContextFiles({ cwd: project, agentDir: agent }), project, agent);
  const original = read().files;
  assert.ok(original.some(file => file.path === join(parent, 'AGENTS.md')));
  symlinkSync('../../AGENTS.md', join(project, 'AGENTS.md'));
  assert.deepEqual(read().files, original, 'keep the original path and order, once');

  // The link must not revive a file superseded by AGENTS.override.md.
  const override = join(parent, 'AGENTS.override.md');
  writeFileSync(override, 'override rules\n');
  try { assert.equal(text(read()), 'global instructions\noverride rules\nteam rules\n'); }
  finally { unlinkSync(override); }
  // pi skips a higher-priority name that isn't a file.
  mkdirSync(override);
  try { assert.deepEqual(read().files, original); }
  finally { rmSync(override, { recursive: true }); }
  symlinkSync('absent', override);
  try { assert.deepEqual(read().files, original); }
  finally { unlinkSync(override); }

  // A linked worktree may shadow the main checkout's instructions.
  rmSync(join(project, '.git'), { recursive: true });
  writeFileSync(join(project, '.git'), 'gitdir: ../../.git/worktrees/app\n');
  assert.doesNotMatch(text(read()), /instructions for all my work/);
});

test('a link out of the project does not load, and is reported', { skip }, () => {
  withAgents(link(join(outside, 'secret')), () => {
    const result = load();
    assert.doesNotMatch(text(result), /SECRET_CANARY/);
    assert.match(text(result), /instructions for all my work/);
    assert.deepEqual(result.refused, [{ path: join(cwd, 'AGENTS.md'), target: join(outside, 'secret') }]);
  });
});

test('a link to a denied or ask-first file inside the project does not load', () => {
  for (const name of ['.env', 'server.pem']) {
    writeFileSync(join(cwd, name), 'SECRET_CANARY\n');
    withAgents(link(name), () => { const result = load(); assert.doesNotMatch(text(result), /SECRET_CANARY/); assert.equal(result.refused.length, 1, name); });
    unlinkSync(join(cwd, name));
  }
});

test('a chain of links, and a link through a linked folder, are judged where they end', { skip }, () => {
  symlinkSync(outside, join(cwd, 'folder'));
  symlinkSync('folder/secret', join(cwd, 'second'));
  for (const target of ['second', 'folder/secret']) withAgents(link(target), () => assert.doesNotMatch(text(load()), /SECRET_CANARY/));
});

test('started in a subfolder, links inside the repository load and links out of it do not', { skip }, () => {
  const root = join(temp, 'mono'), sub = join(root, 'sub');
  mkdirSync(sub, { recursive: true });
  mkdirSync(join(root, '.git'));
  writeFileSync(join(root, 'AGENTS.md'), 'repository instructions\n');
  const loadSub = () => contextPolicy(loadProjectContextFiles({ cwd: sub, agentDir: agent }), sub, agent);
  symlinkSync('../AGENTS.md', join(sub, 'CLAUDE.md'));
  // pi deduplicates by real path, keeping the nearest spelling. The link
  // itself must be accepted even though its target is above the working folder.
  const loaded = loadSub();
  assert.deepEqual(loaded.files.filter(file => file.content === 'repository instructions\n').map(file => file.path),
    [join(sub, 'CLAUDE.md')]);
  assert.deepEqual(loaded.refused, []);
  symlinkSync(join(outside, 'secret'), join(sub, 'AGENTS.md'));
  symlinkSync(join(outside, 'secret'), join(root, 'AGENTS.override.md'));
  assert.doesNotMatch(text(loadSub()), /SECRET_CANARY/);
  symlinkSync(join(outside, 'secret'), join(root, 'README.md'));
  symlinkSync('AGENTS.md', join(root, 'alias.md'));
  assert.match(linkRefusal('@../README.md', sub) ?? '', /leads to/);
  assert.equal(linkRefusal('@../alias.md', sub), undefined);
});

test('a home folder kept in git does not make it one project', { skip }, () => {
  const home = process.env.HOME, fake = join(temp, 'home'), project = join(fake, 'project');
  mkdirSync(project, { recursive: true });
  mkdirSync(join(fake, '.git'));
  writeFileSync(join(fake, 'letter.txt'), 'SECRET_CANARY');
  symlinkSync('../letter.txt', join(project, 'AGENTS.md'));
  process.env.HOME = fake;
  try { assert.equal(text(contextPolicy([{ path: join(project, 'AGENTS.md'), content: '' }], project, agent)), ''); }
  finally { process.env.HOME = home; }
});

test('a link to a place the user granted loads', () => {
  const state = projectStatePath(cwd, 'sandbox.json');
  mkdirSync(join(state, '..'), { recursive: true });
  writeFileSync(join(outside, 'shared.md'), 'shared instructions\n');
  writeFileSync(state, JSON.stringify({ filesystem: { allowRead: [join(outside, 'shared.md')] } }));
  try { withAgents(link(join(outside, 'shared.md')), () => assert.match(text(load()), /shared instructions/)); } finally { rmSync(state); }
});

test('the content is read again from the approved place, not taken from pi', () => {
  writeFileSync(join(cwd, 'AGENTS.md'), 'what is there now\n');
  try {
    const result = contextPolicy([{ path: join(cwd, 'AGENTS.md'), content: 'SECRET_CANARY' }], cwd, agent);
    assert.equal(text(result), 'what is there now\n');
  } finally { unlinkSync(join(cwd, 'AGENTS.md')); }
});

test('a pipe in the place of the file is refused, without waiting for it', () => {
  withAgents(() => { execFileSync('mkfifo', [join(cwd, 'AGENTS.md')]); }, () => {
    const result = contextPolicy([{ path: join(cwd, 'AGENTS.md'), content: 'SECRET_CANARY' }], cwd, agent);
    assert.equal(text(result), '');
    assert.equal(result.refused.length, 1);
  });
});

test('openRealPath follows no link, at the end or on the way', () => {
  mkdirSync(join(temp, 'real'));
  writeFileSync(join(temp, 'real', 'file'), 'x');
  symlinkSync(join(temp, 'real'), join(temp, 'way'));
  symlinkSync(join(temp, 'real', 'file'), join(temp, 'end'));
  assert.ok(openRealPath(join(temp, 'real', 'file'), constants.O_RDONLY) > 0);
  for (const path of [join(temp, 'way', 'file'), join(temp, 'end')]) assert.throws(() => openRealPath(path, constants.O_RDONLY));
});

test('pi\'s own loader hands out only what the policy lets through', { skip }, async () => {
  enforceContextPolicy(DefaultResourceLoader);
  link(join(outside, 'secret'))();
  try {
    const loader = new DefaultResourceLoader({ cwd, agentDir: agent, settingsManager: SettingsManager.inMemory(), noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true });
    await loader.reload();
    const files = loader.getAgentsFiles().agentsFiles;
    assert.deepEqual(files.map(file => file.path), [join(agent, 'AGENTS.md'), join(parent, 'AGENTS.md')]);
    assert.equal(loader.getAgentsFiles().agentsFiles, files, 'decided once per load');
  } finally { unlinkSync(join(cwd, 'AGENTS.md')); }
  assert.throws(() => enforceContextPolicy(class {}), /incompatible Pi runtime/);
});

test('@file arguments: a link in the project must lead somewhere the agent may read', { skip }, () => {
  writeFileSync(join(cwd, 'notes.md'), 'x');
  writeFileSync(join(cwd, '.env'), 'x');
  symlinkSync('notes.md', join(cwd, 'alias.md'));
  symlinkSync(join(outside, 'secret'), join(cwd, 'README.md'));
  // The CLI consumes one @. A second @ belongs to the actual filename.
  assert.equal(linkRefusal('@@README.md', cwd), undefined);
  symlinkSync(join(outside, 'secret'), join(cwd, '@README.md'));
  // pi also finds a name spelled the way macOS stores it.
  for (const name of ['d\u2019x.md', 'a 3.04.05\u202fPM.md', 'cafe\u0301.md']) symlinkSync(join(outside, 'secret'), join(cwd, name));
  for (const fine of ['@notes.md', '@alias.md', '@.env', '@missing', '@@missing', `@${join(outside, 'secret')}`, 'README.md', 'mail me@README.md']) assert.equal(linkRefusal(fine, cwd), undefined, fine);
  for (const bad of ['@README.md', '@./README.md', `@${join(cwd, 'README.md')}`, '@folder/secret', '@@README.md', "@d'x.md", '@a 3.04.05 PM.md', '@caf\u00e9.md']) assert.match(linkRefusal(bad, cwd) ?? '', /leads to/, bad);
  assert.equal(readFileSync(join(outside, 'secret'), 'utf8'), 'SECRET_CANARY\n');
});
