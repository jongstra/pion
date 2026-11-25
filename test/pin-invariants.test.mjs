// Rules about the shape of the code. CLAUDE.md states them in words; these
// tests make a second place that does the same thing a decision, not an
// accident. When one fails, read the rule in docs/developing.md first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
const PKG_ROOT = join(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8'));

/** Pion's own source files, as paths from the package root. */
const sources = ['lib', 'extensions', 'bin'].flatMap(dir => readdirSync(join(PKG_ROOT, dir)).map(name => `${dir}/${name}`));
/** What puts the sandbox rules together, and its parts. */
const RULES = ['lib/sandbox-policy.mjs', 'lib/git-protections.mjs', 'lib/secret-files.mjs', 'lib/home-content.mjs'];
/** The source files whose text matches. @param {RegExp} pattern */
const using = pattern => sources.filter(file => pattern.test(readFileSync(join(PKG_ROOT, file), 'utf8'))).sort();

test("Pion's command runner always cleans sandbox mount points", () => {
  const src = readFileSync(join(PKG_ROOT, "lib/sandbox-exec.mjs"), "utf8");
  assert.match(src, /finally\s*\{[^}]*sandboxManager\.cleanupAfterCommand\(\)/s);
});

test('the installed sandbox engine matches the exact production pin', () => {
  const engine = JSON.parse(readFileSync(join(PKG_ROOT, 'node_modules/@anthropic-ai/sandbox-runtime/package.json'), 'utf8'));
  assert.match(pkg.dependencies['@anthropic-ai/sandbox-runtime'], /^\d+\.\d+\.\d+$/);
  assert.equal(engine.version, pkg.dependencies['@anthropic-ai/sandbox-runtime']);
});

// session_start handlers run in this order: the mode must be settled before
// the sandbox reads it, and the sandbox comes last.
test('the security extensions are all loaded, the mode before the sandbox and the sandbox last', () => {
  const order = pkg.pi.extensions;
  for (const name of ['provider', 'mode', 'search', 'files', 'guard', 'read-guard', 'write-guard', 'sandbox']) {
    assert.ok(order.includes(`./extensions/${name}.ts`), `${name} is loaded`);
  }
  assert.ok(order.indexOf('./extensions/mode.ts') < order.indexOf('./extensions/sandbox.ts'));
  assert.equal(order.at(-1), './extensions/sandbox.ts');
});

// pi keeps one editor component: a second extension that sets one silently
// replaces the first.
test('only the completion chain replaces the editor', () => {
  assert.deepEqual(using(/\.setEditorComponent\b/), ['extensions/completion-chain.ts']);
});

// A new check on a file tool call is a step in authorizeFile, never a second
// decision somewhere else.
test('one function decides about a file tool call, and one extension calls it', () => {
  // context-files.mjs is no tool call: it asks the same question about what pi loads at start.
  assert.deepEqual(using(/\bauthorizeFile\(/), ['extensions/guard.ts', 'lib/authorize.mjs', 'lib/context-files.mjs']);
});

// The check and the opening of a file are two moments. The second one belongs
// to the sandbox: pi's own file tools would open it with the user's rights.
test('the file tools get their operations from the sandbox, in one place', () => {
  assert.deepEqual(using(/create(Read|Edit|Write)ToolDefinition\(/), ['extensions/files.ts']);
  const src = readFileSync(join(PKG_ROOT, 'extensions/files.ts'), 'utf8');
  for (const tool of ['Read', 'Edit', 'Write']) {
    assert.match(src, new RegExp(`create${tool}ToolDefinition\\(ctx\\.cwd, \\{[^}]*operations: ${tool.toLowerCase()}Operations\\(ctx\\.cwd`));
  }
  assert.doesNotMatch(readFileSync(join(PKG_ROOT, 'extensions/search.ts'), 'utf8'), /node:fs/, 'ls lists in the sandbox');
});

// Every command the agent runs goes through lib/sandbox-exec.mjs. The others
// start something the agent does not choose: pi itself (launcher), ripgrep
// with fixed arguments (secret-files), and the docs tool for a command the
// user typed (context.ts, install-docs). A new name here needs that question
// answered: can the agent decide what runs?
test('only the known places start a process', () => {
  assert.deepEqual(using(/node:child_process/), ['bin/install-docs.mjs', 'extensions/context.ts',
    'lib/launcher.mjs', 'lib/sandbox-exec.mjs', 'lib/secret-files.mjs']);
});

// "Does this path lie in that folder" was written out in sixteen places, and
// the copies drifted: some forgot that `/` holds everything, one left out the
// folder itself under the same name. Use isWithin, or insideRoots for rules
// with a `*`.
test('only paths.mjs spells out whether a path lies in a folder', () => {
  assert.deepEqual(using(/\.startsWith\((?:[^()]*\+\s*['"`]\/['"`]|`\$\{[^}]+\}\/`)\)|\.endsWith\(['"`]\/['"`]\)\s*\?/), ['lib/paths.mjs']);
});

// Only "nothing is there" lets a protection be left out; every other error
// closes the folder whole. Which errors say so is decided once: gone, present.
test('only paths.mjs decides which errors say that nothing is there', () => {
  // sandbox-files.mjs names the code to pass on what a command reported.
  assert.deepEqual(using(/ENOTDIR/), ['lib/paths.mjs', 'lib/sandbox-files.mjs']);
});

// Closed mode suspends the session's domain exceptions. Put together by hand,
// one caller forgets the mode and lets a suspended exception through. Use
// allowedDomains. profiles.mjs adds a saved profile to the base one: another thing.
test("only allowedDomains adds the session's domains to the allowed ones", () => {
  assert.deepEqual(using(/allowedDomains,\s*\.\.\./), ['lib/profiles.mjs', 'lib/sandbox-policy.mjs']);
});

// A saved "open" that a policy file forbids is restricted. Whoever decides by
// the saved mode alone opens what the policy closed. Use effectiveMode. mode.ts
// reads the saved one to say that the two differ, and to refuse a switch to open.
test('only effectiveMode turns the saved mode into the mode in force', () => {
  assert.deepEqual(using(/\b(getMode|openModeAllowed)\(/), ['extensions/mode.ts', 'lib/mode.mjs']);
});

// What the user allowed is one model: a kind, a scope and a rule. Written out
// per command, taking one back existed twice, and where each kind is kept was
// spelled four times. Use addException, removeException and userExceptions.
test('only exceptions.mjs knows where an exception is kept, and changes one', () => {
  assert.deepEqual(using(/['"](readPaths|writePaths|allowRead|allowWrite)['"]/), ['lib/exceptions.mjs']);
  assert.deepEqual(using(/allowances(\.\w+|\[\w+\])\s*(\?\?=|=(?![=>]))|\b(allowances\.\w+|domains|readPaths|writePaths|secretPaths)\.push\(/), ['lib/exceptions.mjs']);
});

// An extension asks the user. What there is to ask is decided in lib, where
// it can be tested without one: commandHostNeeds, as authorizeFile for files.
test('only permissions.mjs decides what a host named in a command needs', () => {
  assert.deepEqual(using(/\b(shellHostVerdict|loopbackNeeds)\(/), ['lib/address.mjs', 'lib/permissions.mjs']);
});

// The rules are made from one look at the disk (observe), and the next tool
// call compares a later look with that same one. Two lists kept beside it had
// to say what the rules were made from, and nothing held them to it: a search
// ran twice per refresh, and one list counted folders the rules left out.
test('the sandbox rules are made from the look that the next tool call is compared with', () => {
  assert.deepEqual(using(/\bbuildRuntimeConfig\(/), ['extensions/sandbox.ts', 'lib/sandbox-policy.mjs']);
  const extension = readFileSync(join(PKG_ROOT, 'extensions/sandbox.ts'), 'utf8');
  assert.match(extension, /observed = observe\([^)]*\);[^]{0,300}buildRuntimeConfig\([^;]*\{ observed,/);
  assert.match(extension, /sameLook\(look, observed\)/);
  // What a look finds is passed along, never kept in the module between two calls.
  for (const part of RULES) assert.doesNotMatch(readFileSync(join(PKG_ROOT, part), 'utf8'), /^(?:const \w+ = new (?:Map|Set)\(|let )/m, part);
});

// sandbox-policy.mjs held six things in 50 KB. What it puts together now lies
// in modules of its own, which know nothing of it: each can be read and tested
// alone. A file that grows past 40 KB is a decision: split it by what it is
// about, or raise the number here and say why.
test('the sandbox rules are split by what they are about, and no source file outgrows a reading', () => {
  for (const part of RULES.slice(1)) assert.doesNotMatch(readFileSync(join(PKG_ROOT, part), 'utf8'), /sandbox-policy\.mjs['"]/, `${part} does not use what is made of it`);
  assert.deepEqual(sources.filter(file => statSync(join(PKG_ROOT, file)).size > 40_000), []);
});

// The doctor must work when the sandbox engine does not: it loads
// sandbox-state.mjs, which checks the engine's patch, inside a try. So nothing
// it imports at its top may lead there. sandbox-policy.mjs is on that way,
// which is why writeRoots is not in write-roots.mjs, beside effectiveWriteRoots.
test('the doctor does not load the sandbox engine through its imports', () => {
  const imports = (/** @type {string} */ file) => [...readFileSync(join(PKG_ROOT, file), 'utf8').matchAll(/^import [^;]*? from ['"]\.\/([\w-]+\.mjs)['"]/gm)].map(match => `lib/${match[1]}`);
  const reached = new Set(['lib/doctor.mjs']);
  for (const file of reached) for (const next of imports(file)) reached.add(next);
  assert.ok(reached.has('lib/sandbox-policy.mjs') && !reached.has('lib/sandbox-state.mjs'), [...reached].join(' '));
});

// A refusal says whether a person gave it (Refusal.byUser): only a person's no
// is remembered. Guessed from the session (a UI, the mode), a rule's no was
// remembered as the user's, and came back with advice that could not work.
test('what is remembered as declined is what a person declined', () => {
  const lines = readFileSync(join(PKG_ROOT, 'extensions/sandbox.ts'), 'utf8').split('\n').filter(line => /refused(?:Hosts|Reads)\.add\(/.test(line));
  assert.equal(lines.length, 2);
  for (const line of lines) assert.match(line, /^\s*if \(failure\??\.byUser\) refused/, line.trim());
});

// A secret file is allowed per tool, under a key made of both. How that key
// is written was spelled out where it was made and in three places that took it apart.
test('only exceptions.mjs writes and reads the key of a secret-file allowance', () => {
  assert.deepEqual(using(/indexOf\(':'\)|\.replace\(':',|\$\{tool\}:/), ['lib/exceptions.mjs']);
});

// A saved profile is brought up to what its mode requires in one way
// (materializeProfile). The launcher did by hand what applyMode does, and both
// read the file twice to learn whether it parsed. policy.mjs reconciles too,
// to work out the policy in force: it writes nothing.
test('only materializeProfile rewrites a saved profile', () => {
  assert.deepEqual(using(/\breconcileSandbox\(/), ['lib/mode.mjs', 'lib/policy.mjs', 'lib/profiles.mjs']);
  assert.deepEqual(using(/resolveProfileSymlinks\(reconcileSandbox\(/), ['lib/mode.mjs']);
});

// What Pion tells the agent below a tool's result has one form, written once.
test('a line from Pion below a tool result is written in one place', () => {
  assert.deepEqual(using(/\[Pion: \$\{/), ['extensions/sandbox.ts']);
  assert.equal(readFileSync(join(PKG_ROOT, 'extensions/sandbox.ts'), 'utf8').match(/\[Pion: \$\{/g)?.length, 1);
});

// Open for writing in every profile, and skipped where folders are added.
test('the temp folders are named in one place', () => {
  assert.deepEqual(using(/['"]\/private\/tmp['"]/), ['lib/profiles.mjs']);
});
