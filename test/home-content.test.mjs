// "Protect home content": commands may read the project, the user's tools and
// what the user grants, not the user's own content. In the home folder that
// content is everything that is not hidden.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blockedHomeReads, groupDenies, homeContentDenies, homeListing, linkedTools, mayHaveBlockedRead, NOT_IN_A_PROFILE, pathsInCommand, pathToolFolders, protectedTarget } from '../lib/home-content.mjs';

const home = '/home/dev';

test('only a successful home listing is shared for one evaluation', () => {
  let reads = 0;
  const names = ['.gitconfig@', 'Notes', 'Numbers'];
  const read = (/** @type {string} */ dir) => {
    if (dir === home && ++reads === 1) throw new Error('temporary failure');
    return lister({ [home]: names })(dir);
  };
  const list = homeListing(home, read);
  assert.throws(() => list(home), /temporary failure/);
  assert.deepEqual(linkedTools({ home, path: [], list }), [home + '/.gitconfig']);
  const closed = homeContentDenies({ home, keep: [], list });
  assert.deepEqual(groupDenies(closed, [], list), [home + '/N*']);
  assert.equal(reads, 2);
  assert.notEqual(list('/bin'), list('/bin'));
  names.push('New');
  assert.ok(homeContentDenies({ home, keep: [], list: homeListing(home, read) }).includes(home + '/New'));
  assert.equal(reads, 3);
});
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

test('a folder that cannot be listed is never passed over in silence', () => {
  const failing = (/** @type {string} */ at, /** @type {string} */ code) => (/** @type {string} */ dir) => {
    if (dir === at) throw Object.assign(new Error(code), { code });
    return lister({ [home]: ['Documents', 'Projects'] })(dir);
  };
  /** @type {string[]} */ const notices = [];
  const listed = (/** @type {string} */ at, /** @type {string} */ code) => homeContentDenies({ home, keep: [`${home}/Projects/app`], list: failing(at, code), onNotice: m => notices.push(m) }).sort();
  // The project lies below a folder the user may not list: its siblings cannot
  // be named, so nothing below that folder is denied rather than everything.
  for (const code of ['EACCES', 'EPERM']) assert.deepEqual(listed(`${home}/Projects`, code), [`${home}/Documents`]);
  assert.equal(notices.length, 2);
  assert.match(notices[0], /Projects cannot be listed/);
  // Gone by now: nothing to close. Anything else stops the command.
  assert.deepEqual(listed(`${home}/Projects`, 'ENOENT'), [`${home}/Documents`]);
  assert.deepEqual(listed(home, 'ENOENT'), []);
  for (const [at, code] of [[`${home}/Projects`, 'EMFILE'], [home, 'EACCES'], [home, 'EMFILE'], [home, 'EIO']]) assert.throws(() => listed(at, code), /cannot be listed/);
});

test('a home folder that is the whole system is not closed, and Pion says so', () => {
  /** @type {string[]} */ const notices = [];
  assert.deepEqual(homeContentDenies({ home: '/', keep: ['/srv/app'], list: () => [{ name: 'usr', link: false }], onNotice: m => notices.push(m) }), []);
  assert.equal(notices.length, 1);
});

// A decision, not an accident: `/` holds the home folder like any folder around it.
test('a project or grant of / leaves nothing in the home folder to close, as one of the home folder does', () => {
  const list = () => [{ name: 'Documents', link: false }];
  for (const keep of ['/', '/home', '/home/u']) assert.deepEqual(homeContentDenies({ home: '/home/u', keep: [keep], list }), [], keep);
  assert.deepEqual(homeContentDenies({ home: '/home/u', keep: ['/srv/app'], list }), ['/home/u/Documents']);
});

test('names that a sandbox profile cannot spell are reported on macOS', () => {
  const tree = { [home]: ['a\x01b', 'c\x1bd', 'e\tf', 'g\ufffdh'] };
  /** @type {string[]} */ const notices = [];
  const onNotice = (/** @type {string} */ m) => notices.push(m);
  assert.deepEqual(denies(tree, [], { unwritable: NOT_IN_A_PROFILE, onNotice }), [`${home}/e\tf`]);
  assert.equal(notices.length, 3);
  assert.equal(denies(tree, [], { onNotice }).length, 3, 'on Linux any valid name can be a rule');
});

test('the trash is closed, unless the user allowed it or a folder in it', () => {
  const trash = `${home}/.Trash`;
  const tree = { [home]: ['.Trash', 'Documents'], [trash]: ['old', 'other'] };
  assert.deepEqual(denies(tree, [], { also: [trash] }), [trash, `${home}/Documents`]);
  assert.deepEqual(denies(tree, [], { also: [trash], limit: 1 }), [trash], 'explicit entries stay protected at the cap');
  assert.deepEqual(denies(tree, [trash], { also: [trash] }), [`${home}/Documents`]);
  assert.deepEqual(denies(tree, [`${trash}/old`], { also: [trash] }), [`${trash}/other`, `${home}/Documents`]);
  assert.deepEqual(denies(tree, [home], { also: [trash] }), []);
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
  const file = '/home/dev/Documents/Client  Files/notes.txt';
  for (const command of ['cat "$HOME/Documents/Client  Files/notes.txt"', "cat '" + file + "'",
    'cat ~/Documents/Client\\ \\ Files/notes.txt', 'cat ~/Documents/"Client  Files"/notes.txt']) {
    assert.deepEqual(paths(command), [file]);
  }
  for (const command of ['cat "$HOME/Documents/$client/notes"', 'cat "$HOME/Documents/Client Files',
    'cat "$HOME/Documents/$(choose)"', 'cat ~/Documents/*/notes', 'ls ~/Documents/{Client,Private}',
    'ls \\$HOME/Documents', 'ls \\~/Documents', "ls '$HOME/Documents'"]) assert.deepEqual(paths(command), []);
  assert.deepEqual(paths('ls ${HOME}/Documents'), ['/home/dev/Documents']);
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

test('only potential read failures in the output tail call for home rules', () => {
  assert.equal(mayHaveBlockedRead('all checks passed\n'), false);
  assert.equal(mayHaveBlockedRead('EPERM\n' + 'x'.repeat(20000)), false);
  for (const message of ['EACCES', 'ENOENT', 'EPERM', 'Operation not permitted', 'permission denied', 'Cannot open']) {
    assert.ok(mayHaveBlockedRead('warning: ' + message + '\ncompleted successfully'));
  }
});

test('a program that could not open something in a closed folder leads to a question about that folder', () => {
  const denies = ['/home/dev/Documents', '/home/dev/Projects/shared lib', '/home/dev/Projects/lib'];
  const isFolder = (/** @type {string} */ path) => denies.includes(path);
  const ask = (/** @type {string} */ output) => blockedHomeReads(output, home, '/home/dev/Projects/app', denies, path => path, isFolder);
  assert.deepEqual(ask("PermissionError: [Errno 1] Operation not permitted: '../shared lib/m.py'"), ['/home/dev/Projects/shared lib']);
  assert.deepEqual(ask("Error: Cannot find module '../lib'\nRequire stack:"), ['/home/dev/Projects/lib']);
  assert.deepEqual(ask('ls: /home/dev/Documents: Operation not permitted'), ['/home/dev/Documents']);
  assert.deepEqual(ask('cat: /home/dev/Documents/Client Files/notes.txt: Permission denied'), ['/home/dev/Documents/Client Files']);
  assert.deepEqual(ask('Directory /home/dev/Documents/work not found'), []);
  assert.deepEqual(ask('open /home/dev/Documents/work Permission denied'), []);
  assert.deepEqual(ask('/home/dev/Documents/work/file:12:8: Permission denied'), ['/home/dev/Documents/work']);
  assert.deepEqual(ask('cat: ~/Documents/a.txt: No such file or directory'), ['/home/dev/Documents']);
  assert.deepEqual(ask("x.c:1:10: fatal error: '../lib/m.h' file not found"), ['/home/dev/Projects/lib']);
  assert.deepEqual(ask("fatal: unable to access '/home/dev/Documents/gitconfig': Operation not permitted"), ['/home/dev/Documents'], 'git, for an included config');
  assert.deepEqual(ask('/home/dev/Documents is mentioned, and nothing failed'), []);
  assert.deepEqual(ask('cat: ./missing: No such file or directory'), [], 'a path in the project');
  assert.deepEqual(ask('cat: /home/dev/.cargo/x: Permission denied'), [], 'a folder that is not closed');
});

// On macOS the time to start a command grows with the square of the number of
// rules: 1,900 neighbours of a project made every command take ten seconds.
test('closed entries that share a beginning become one rule, which never covers what stays readable', () => {
  const group = (/** @type {string[]} */ names, /** @type {string[]} */ keep, /** @type {string[]} */ others = []) =>
    groupDenies(names.map(name => `${home}/Projects/${name}`), keep.map(path => `${home}/Projects/${path}`), () => [...names, ...others].map(name => ({ name, link: false })))
      .map(path => path.slice(`${home}/Projects/`.length)).sort();
  assert.deepEqual(group(['bar', 'baz', 'other'], ['app']), ['b*', 'other'], 'one entry keeps its own name');
  assert.deepEqual(group(['api', 'apple', 'apply', 'b1', 'b2'], ['app']), ['api', 'appl*', 'b*']);
  assert.deepEqual(group(['a', 'ap'], ['app']), ['a', 'ap'], 'a name the project starts with has no beginning of its own');
  assert.deepEqual(group(['APPLE', 'apply'], ['App']), ['APPLE', 'apply'], 'upper and lower case are the same name on macOS');
  assert.deepEqual(group(['bar', 'baz'], ['app', 'bass/sub']), ['bar', 'baz'], 'a kept folder that does not exist yet');
  assert.deepEqual(group(['bar', 'baz'], ['app'], ['ba-link']), ['bar', 'baz'], 'a link that is not denied');
  assert.deepEqual(group(['eva', 'eve'], ['e\u0301cole', '\u00e9t\u00e9']), ['ev*'], 'accents');
  assert.deepEqual(group(['eva', 'eve'], ['\u00e9']), ['ev*']);
  assert.deepEqual(group(['.a1', '.a2', '(1', '(2', '\u00fcb1', '\u00fcb2'], ['app']), ['(*', '.*', '\u00fc*'], 'any character, or every command is slow');
  assert.deepEqual(group(['u\u0308b1', 'u\u0308b2'], ['app']), ['u\u0308*'], 'a letter with its accent');
  assert.deepEqual(group(['\u00e9a', '\u00e9b'], ['e\u0301cole']), ['\u00e9a', '\u00e9b'], 'one letter, two spellings');
  for (const others of [['.dot', 'E\u0301cole', 'beta'], ['beta', '.dot', 'E\u0301cole']]) {
    assert.deepEqual(group(['écran1', 'écran2', 'book', 'boot'], ['APP/sub'], others), ['bo*', 'écr*']);
  }
  assert.deepEqual(group(['\ud83d\ude00a', '\ud83d\ude00b'], ['\ud83d\ude01']), ['\ud83d\ude00*'], 'no half character');
  assert.deepEqual(group(['a\t1', 'a\t2'], ['app']), ['a\t1', 'a\t2'], 'no control character');
  const many = Array.from({ length: 1900 }, (_, i) => `neighbour-${i}`);
  assert.equal(group(many, ['neighbour-x']).length, 10);
});

test('a message that says something stays open is marked as such, so that it is shown first', () => {
  /** @type {(boolean | undefined)[]} */ const marks = [];
  /** @type {import('../lib/display.mjs').Notice} */
  const onNotice = (_message, staysOpen) => { marks.push(staysOpen); };
  homeContentDenies({ home: '/', keep: ['/srv/app'], list: () => [], onNotice });
  homeContentDenies({ home: '/home/u', keep: ['/srv/app'], list: () => [{ name: 'a*b', link: false }], onNotice });
  homeContentDenies({ home: '/home/u', keep: ['/srv/app'], limit: 1, list: () => [{ name: 'one', link: false }, { name: 'two', link: false }], onNotice });
  assert.deepEqual(marks, [true, true, true]);
});
