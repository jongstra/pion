// "Protect home content": commands may read the project, the user's tools and
// what the user grants, not the user's own content. In the home folder that
// content is everything that is not hidden.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { homeContentDenies, pathsInCommand, pathToolFolders, protectedTarget } from '../lib/home-content.mjs';

const home = '/home/dev';
/** A fake home folder: path → entries; a name ending in `@` is a symlink.
 * @param {Record<string, string[]>} tree */
const lister = (tree) => (/** @type {string} */ dir) => (tree[dir] ?? []).map(name =>
  name.endsWith('@') ? { name: name.slice(0, -1), link: true } : { name, link: false });
/** @param {Record<string, string[]>} tree @param {string[]} keep @param {object} [more] */
const denies = (tree, keep, more = {}) => homeContentDenies({ home, keep, list: lister(tree), ...more }).sort();

test('everything in the home folder that is not hidden is denied; hidden tool folders stay readable', () => {
  const tree = { [home]: ['.gitconfig', '.cargo', '.ssh', 'Documents', 'Downloads', 'notes.txt', 'Projects'] };
  assert.deepEqual(denies(tree, []), ['Documents', 'Downloads', 'Projects', 'notes.txt'].map(n => `${home}/${n}`));
});

test('the project stays readable, and only its siblings are denied on the way to it', () => {
  const tree = {
    [home]: ['.cargo', 'Documents', 'Projects'],
    [`${home}/Projects`]: ['app', 'other', '.hidden-repo', 'client'],
    [`${home}/Projects/client`]: ['billing', 'web'],
  };
  assert.deepEqual(denies(tree, [`${home}/Projects/app`]),
    [`${home}/Documents`, `${home}/Projects/.hidden-repo`, `${home}/Projects/client`, `${home}/Projects/other`]);
  // Two kept folders under different parents: each parent is walked, nothing kept is denied.
  assert.deepEqual(denies(tree, [`${home}/Projects/app`, `${home}/Projects/client/web`]),
    [`${home}/Documents`, `${home}/Projects/.hidden-repo`, `${home}/Projects/client/billing`, `${home}/Projects/other`]);
  // A kept folder covers everything below it.
  assert.deepEqual(denies(tree, [`${home}/Projects`]), [`${home}/Documents`]);
});

test('a kept folder that does not exist yet still keeps its place readable', () => {
  const tree = { [home]: ['Documents', 'Library'], [`${home}/Library`]: ['Caches', 'Mail', 'Messages'] };
  assert.deepEqual(denies(tree, [`${home}/Library/Caches`, `${home}/Library/Python`, `${home}/go`]),
    [`${home}/Documents`, `${home}/Library/Mail`, `${home}/Library/Messages`]);
});

test('nothing is denied when the project is the home folder itself, or contains it', () => {
  const tree = { [home]: ['Documents', 'Projects'] };
  assert.deepEqual(denies(tree, [home]), []);
  assert.deepEqual(denies(tree, ['/home']), []);
});

// A link is judged where it points: inside the home folder that place is
// listed anyway, outside it this rule does not apply.
test('links are not denied themselves', () => {
  const tree = { [home]: ['Documents', 'docs@', 'brew@'] };
  assert.deepEqual(denies(tree, []), [`${home}/Documents`]);
});

// A deny rule with `*` in it is a wildcard: `~/*` would close everything,
// the project included. Such an entry is left out, and Pion says so.
test('an entry with * in its name is not turned into a rule', () => {
  const tree = { [home]: ['Documents', '*', 'draft*.txt'] };
  /** @type {string[]} */ const notices = [];
  assert.deepEqual(denies(tree, [], { onNotice: (/** @type {string} */ m) => notices.push(m) }), [`${home}/Documents`]);
  assert.equal(notices.length, 2);
  assert.match(notices[0], /stays readable/);
});

test('folders outside the home folder never matter', () => {
  const tree = { [home]: ['Documents'] };
  assert.deepEqual(denies(tree, ['/srv/project', '/tmp']), [`${home}/Documents`]);
});

test('the list is capped, and says so', () => {
  const tree = { [home]: Array.from({ length: 30 }, (_, i) => `folder${String(i).padStart(2, '0')}`) };
  /** @type {string[]} */ const notices = [];
  assert.equal(denies(tree, [], { limit: 10, onNotice: (/** @type {string} */ m) => notices.push(m) }).length, 10);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /more than 10/);
});

test('a folder on the way to the project that cannot be listed is left alone', () => {
  const list = (/** @type {string} */ dir) => {
    if (dir === `${home}/Projects`) throw new Error('EACCES');
    return lister({ [home]: ['Documents', 'Projects'] })(dir);
  };
  // The project lies below a folder Pion cannot list: its siblings cannot be
  // named, so nothing below that folder is denied rather than everything.
  assert.deepEqual(homeContentDenies({ home, keep: [`${home}/Projects/app`], list }).sort(), [`${home}/Documents`]);
});

// What is on PATH is a tool by the user's own choice. A `bin` folder is the
// front of an installation (an SDK, a language version) that needs the rest
// of it; directly in the home folder the folder around it may be anything.
test('folders on PATH inside the home folder are tools; a bin folder stands for the installation around it', () => {
  const tools = (/** @type {string[]} */ entries) => pathToolFolders(entries, home).sort();
  assert.deepEqual(tools(['/usr/bin', '/opt/homebrew/bin']), []);
  assert.deepEqual(tools([`${home}/bin`, `${home}/scripts`]), [`${home}/bin`, `${home}/scripts`]);
  assert.deepEqual(tools([`${home}/development/flutter/bin`, `${home}/Android/Sdk/platform-tools`]),
    [`${home}/Android/Sdk/platform-tools`, `${home}/development/flutter`]);
  assert.deepEqual(tools([`${home}/Projects/bin`]), [`${home}/Projects/bin`], 'not every project');
  assert.deepEqual(tools([home, '/home', `${home}-other/x/bin`]), [], 'never the home folder, or one that only starts like it');
});

// Before a command runs, Pion looks for folders it names outside the project.
test('paths a command names: absolute, home-relative and parent-relative ones', () => {
  const paths = (/** @type {string} */ command) => pathsInCommand(command, '/home/dev', '/home/dev/Projects/app').sort();
  assert.deepEqual(paths('cat ~/Documents/letter.txt'), ['/home/dev/Documents/letter.txt']);
  assert.deepEqual(paths('ls $HOME/Downloads "${HOME}/Desktop"'), ['/home/dev/Desktop', '/home/dev/Downloads']);
  assert.deepEqual(paths('cp ../other/file.txt . && ls ..'), ['/home/dev/Projects', '/home/dev/Projects/other/file.txt']);
  assert.deepEqual(paths('tool --input=/data/set.csv'), ['/data/set.csv']);
  assert.deepEqual(paths('npm test && cat src/app.ts ./notes.md'), [], 'paths inside the project are not of interest');
});

test('the question is about the folder: the one named, or the one a named file lies in', () => {
  const denies = ['/home/dev/Documents', '/home/dev/notes.txt'];
  const isFolder = (/** @type {string} */ path) => ['/home/dev/Documents', '/home/dev/Documents/work'].includes(path);
  assert.equal(protectedTarget('/home/dev/Documents', denies, isFolder), '/home/dev/Documents');
  assert.equal(protectedTarget('/home/dev/Documents/work', denies, isFolder), '/home/dev/Documents/work');
  assert.equal(protectedTarget('/home/dev/Documents/work/letter.txt', denies, isFolder), '/home/dev/Documents/work');
  assert.equal(protectedTarget('/home/dev/notes.txt', denies, isFolder), '/home/dev/notes.txt');
  assert.equal(protectedTarget('/home/dev/.cargo/config', denies, isFolder), undefined);
  assert.equal(protectedTarget('/home/dev/Documents-other', denies, isFolder), undefined);
});
