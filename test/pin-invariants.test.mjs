// Structural checks for the design rules in docs/developing.md. When one
// fails, read the corresponding rule before changing the test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { SandboxRuntimeConfigSchema } from '@anthropic-ai/sandbox-runtime';
import { z } from 'zod/v3';
const PKG_ROOT = join(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8'));

/** @param {string} dir */
const filesIn = dir => readdirSync(join(PKG_ROOT, dir), { recursive: true })
  .map(name => `${dir}/${name}`).filter(file => statSync(join(PKG_ROOT, file)).isFile());
const sources = ['lib', 'extensions', 'bin'].flatMap(filesIn);
const templates = filesIn('templates');
// All structural checks share one snapshot of each file.
const source = Object.fromEntries([...sources, ...templates].map(file => [file, readFileSync(join(PKG_ROOT, file), 'utf8')]));
/** What puts the sandbox rules together, and its parts. */
const RULES = ['lib/sandbox-policy.mjs', 'lib/git-protections.mjs', 'lib/secret-files.mjs', 'lib/home-content.mjs'];
/** The source files whose text matches. @param {RegExp} pattern */
const using = (pattern, files = sources) => files.filter(file => pattern.test(source[file])).sort();

test("Pion's command runner always cleans sandbox mount points", () => {
  const src = source["lib/sandbox-exec.mjs"];
  assert.match(src, /finally\s*\{[^}]*sandboxManager\.cleanupAfterCommand\(\)/s);
});

// Sending a sampling parameter a model did not ask for is what put the
// last-placed harness on the Harness Leaderboard last: at its temperature 0.2
// the board's models reasoned in circles until the time limit, where every
// other harness ran at the server's own default. Pion registers a bare model
// entry and names no sampling field anywhere, so a local server's defaults
// stand. This sees Pion's own source only: it cannot tell whether pi started
// shipping a default of its own, which test/request-shape.test.mjs checks on
// the real request body (and which self-skips where no loopback server runs).
// pi adds other fields to a request through the same setting. Pion uses it for
// one, which turns off Unsloth's own tools (modelEntry): only that exact text
// is left out of the search.
test('no Pion source names a sampling parameter', () => {
  // samplingParams has no trailing \b so samplingParamsByThinkingLevel is
  // caught too; seed and the rest were missing while the test name claimed
  // them all.
  const sampling = /\b(temperature|top_p|topP|top_k|topK|min_p|typical_p|top_a|seed|logit_bias|min_tokens|presence_penalty|frequency_penalty|repetition_penalty)\b|\bsamplingParams/;
  const unslothTools = 'samplingParams: { enable_tools: false }';
  assert.deepEqual(sources.filter(file => sampling.test(source[file].replace(unslothTools, ''))), [], 'a sampling default belongs to the model server, not to Pion');
  assert.deepEqual(using(sampling, templates), [], 'a scaffolded config must not set a sampling parameter either');
});

test('private pi imports stay inside the compatibility modules', () => {
  assert.deepEqual(using(/(?:node_modules\/@earendil-works\/|@earendil-works\/pi-[\w-]+\/dist\/)/),
    ['lib/extension-check.mjs', 'lib/pi-credentials.mjs', 'lib/pi-input.mjs', 'lib/pi-models.mjs', 'lib/pi-session.mjs', 'lib/pi-tools.mjs']);
});

test('the public pi exports patch the same classes the modular CLI runs', async () => {
  const api = await import('@earendil-works/pi-coding-agent');
  const runtime = await import('../node_modules/@earendil-works/pi-coding-agent/dist/core/model-runtime.js');
  const loader = await import('../node_modules/@earendil-works/pi-coding-agent/dist/core/resource-loader.js');
  const interactive = await import('../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js');
  assert.equal(api.ModelRuntime, runtime.ModelRuntime);
  assert.equal(api.DefaultResourceLoader, loader.DefaultResourceLoader);
  assert.equal(api.InteractiveMode, interactive.InteractiveMode);
});

// A change to pi's own pin must prompt review of the scoped override.
test('Pi and Pion share the reviewed minimatch and Undici pins', () => {
  const read = (/** @type {string} */ rel) => JSON.parse(readFileSync(join(PKG_ROOT, rel), "utf8"));
  const pi = read('node_modules/@earendil-works/pi-coding-agent/package.json');
  const fromPi = createRequire(join(PKG_ROOT, 'node_modules', pi.name, 'package.json'));
  const fromPion = createRequire(import.meta.url);
  for (const name of ['minimatch', 'undici']) {
    const pin = pkg.dependencies[name];
    assert.match(pin, /^\d+\.\d+\.\d+$/, 'an exact pin, not a range');
    const override = Object.entries(pkg.overrides[pi.name] ?? {}).filter(([key]) => key.startsWith(name + '@'));
    const expected = pi.dependencies[name] === pin ? [] : [[name + '@' + pi.dependencies[name], '$' + name]];
    assert.deepEqual(override, expected, 'review the override when Pi moves its pin and remove it when both pins match');
    assert.equal(fromPi.resolve(name), fromPion.resolve(name));
    assert.equal(read('node_modules/' + name + '/package.json').version, pin);
  }
});

test('the offline guide identifies the current release', () => {
  const guide = readFileSync(join(PKG_ROOT, 'docs/how-pion-works.html'), 'utf8');
  assert.ok(guide.includes(`Pion ${pkg.version} `), 'update the release in the guide footer');
});

// The repository's own version table is read by users deciding what Pion runs,
// and it went stale on the previous bump. This sees the rows whose
// versions come straight from package.json.
test("the reference's pin table names the versions package.json installs", () => {
  const table = readFileSync(join(PKG_ROOT, 'docs/reference.md'), 'utf8');
  for (const [name, dep] of [['pi-coding-agent', '@earendil-works/pi-coding-agent'],
    ['sandbox-runtime', '@anthropic-ai/sandbox-runtime']]) {
    const row = table.split('\n').find(line => line.startsWith('|') && line.includes(name));
    assert.ok(row, `no table row for ${name}`);
    assert.ok(row.includes(`| ${pkg.dependencies[dep]} `) || row.includes(`| ${pkg.dependencies[dep]}  `),
      `the ${name} row should name ${pkg.dependencies[dep]}: ${row.slice(0, 160)}`);
  }
});

// A reply is answered with a message, never rewritten. message_end can replace
// a finalized assistant turn. Only the output guard returns a replacement,
// and only for tool results. The real handlers are tested in
// extension-guard and extension-tool-call-repair.
test('message_end handlers never replace an assistant message', () => {
  assert.deepEqual(using(/["']message_end["']/), ['extensions/read-guard.ts', 'extensions/tool-call-repair.ts']);
  assert.match(source['extensions/read-guard.ts'], /if \(message\.role !== 'toolResult'\) return;/);
  const src = source['extensions/tool-call-repair.ts'];
  assert.doesNotMatch(src, /return\s*\{[^}]*\bmessage\s*:/,
    'returning a message from message_end would let the host forge a tool call');
});

// Check the minimum even when the provider registration test cannot run a local server.
test('the fallback context window leaves pi room to reply', async () => {
  const { DEFAULT_CONTEXT_WINDOW } = await import('../lib/endpoints.mjs');
  assert.ok(DEFAULT_CONTEXT_WINDOW >= 32768,
    `8192 produced a one-token reply limit and compaction every turn; got ${DEFAULT_CONTEXT_WINDOW}`);
});

test('the sandbox pin and its scoped Zod override still use the v3 schema API', () => {
  const engine = JSON.parse(readFileSync(join(PKG_ROOT, 'node_modules/@anthropic-ai/sandbox-runtime/package.json'), 'utf8'));
  assert.match(pkg.dependencies['@anthropic-ai/sandbox-runtime'], /^\d+\.\d+\.\d+$/);
  assert.equal(engine.version, pkg.dependencies['@anthropic-ai/sandbox-runtime']);
  const override = pkg.overrides[`${engine.name}@${engine.version}`];
  const installed = JSON.parse(readFileSync(join(PKG_ROOT, 'node_modules/zod/package.json'), 'utf8'));
  assert.equal(override?.[`zod@${engine.dependencies.zod}`], installed.version, 'review the Zod override on a runtime upgrade');
  assert.ok(SandboxRuntimeConfigSchema instanceof z.ZodType);
  const network = { allowedDomains: [], deniedDomains: [] };
  const filesystem = { denyRead: [], allowWrite: [], denyWrite: [] };
  assert.equal(SandboxRuntimeConfigSchema.safeParse({ network, filesystem }).success, true);
  assert.equal(SandboxRuntimeConfigSchema.safeParse({ network: { ...network, allowLocalPorts: [0] }, filesystem }).success, false);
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

// Replacing a live editor during startup loses cursor, paste and undo state.
test('no extension replaces the live editor', () => {
  assert.deepEqual(using(/\.setEditorComponent\b/), []);
  assert.deepEqual(using(/\.tryTriggerAutocomplete\b/), ['lib/startup-editor.mjs']);
});

// A new check on a file tool call is a step in authorizeFile, never a second
// decision somewhere else.
test('one function decides about a file tool call, and one extension calls it', () => {
  // context-files.mjs is no tool call: it asks the same question about what pi loads at start.
  // /permissions <path> previews the same verdict without granting anything.
  assert.deepEqual(using(/\bauthorizeFile\(/), ['extensions/guard.ts', 'lib/authorize.mjs', 'lib/context-files.mjs', 'lib/permission-overview.mjs']);
});

// The check and the opening of a file are two moments. The second one belongs
// to the sandbox: pi's own file tools would open it with the user's rights.
test('the file tools get their operations from the sandbox, in one place', () => {
  assert.deepEqual(using(/create(Read|Edit|Write)ToolDefinition\(/), ['extensions/files.ts']);
  const src = source['extensions/files.ts'];
  for (const tool of ['Read', 'Write']) {
    assert.match(src, new RegExp(`create${tool}ToolDefinition\\(ctx\\.cwd, \\{[^}]*operations: ${tool.toLowerCase()}Operations\\(ctx\\.cwd`));
  }
  assert.match(src, /const operations = editOperations\(ctx\.cwd,.*;\s*const tool = createEditToolDefinition\(ctx\.cwd, \{ operations \}\)/);
  assert.match(src, /\.finally\(operations\.close\)/, 'release the pending sandbox even when Pi rejects the edit');
  assert.doesNotMatch(source['extensions/search.ts'], /node:fs/, 'ls lists in the sandbox');
});

// Every command the agent runs goes through lib/sandbox-exec.mjs. The others
// start something the agent does not choose: pi itself (launcher), ripgrep
// with fixed arguments (secret-files), and `ip route` when install.sh runs in a
// container (prepare-config), and system Git in an isolated bare repository
// with a checked destination and no user configuration (git-transport). A new name here needs that question answered:
// can the agent decide what runs?
test('only the known places start a process', () => {
  assert.deepEqual(using(/node:child_process/), ['bin/prepare-config.mjs',
    'lib/git-transport.mjs', 'lib/launcher.mjs', 'lib/sandbox-exec.mjs', 'lib/secret-files.mjs']);
});

// "Does this path lie in that folder" was written out in seventeen places,
// and the copies drifted: some forgot that `/` holds everything, one left out
// the folder itself under the same name. Use isWithin, or insideRoots for
// rules with a `*`. This sees the usual spelling only (starts with the folder
// and a slash): it catches a copy made by habit, not one made on purpose.
test('only paths.mjs writes out "starts with this folder and a slash"', () => {
  assert.deepEqual(using(/\.startsWith\([^;\n]*?\+\s*['"`]\/['"`]\)|\.startsWith\(`\$\{[^}]+\}\/`\)|\.endsWith\(['"`]\/['"`]\)\s*\?/), ['lib/paths.mjs']);
});

// Only "nothing is there" lets a protection be left out; every other error
// closes the folder whole. gone and present say which two errors mean that.
// Where one error is told apart for another reason (home-content.mjs,
// context-files.mjs), that is a question of its own, and not seen here.
test('only paths.mjs names the two errors that say nothing is there', () => {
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
// The second check sees the usual ways to change a session's list, no more.
test('only exceptions.mjs knows where an exception is kept, and changes one', () => {
  assert.deepEqual(using(/['"](readPaths|writePaths|allowRead|allowWrite)['"]/), ['lib/exceptions.mjs']);
  assert.deepEqual(using(/allowances(\.\w+|\[\w+\])\s*(\?\?=|=(?![=>]))|\b(allowances\.\w+|domains|readPaths|writePaths|secretPaths)\.push\(/), ['lib/exceptions.mjs']);
});

// An extension asks the user. What there is to ask is decided in lib, where
// it can be tested without one: commandHostNeeds, as authorizeFile for files.
test('only permissions.mjs decides what a host named in a command needs', () => {
  assert.deepEqual(using(/\b(shellHostVerdict|loopbackNeeds)\(/), ['lib/address.mjs', 'lib/permissions.mjs']);
});

// Two things are compared before each tool call: what lies in the home folder,
// and which folders hold a closed file. They come from the look the rules were
// made from (observe, sameLook). Kept as two lists beside the rules, nothing
// held them to it: a search ran twice per refresh, and one list counted
// folders the rules left out. Whether sameLook compares enough is not seen here.
test('what is compared between tool calls comes from the look the rules were made from', () => {
  assert.deepEqual(using(/\bbuildRuntimeConfig\(/), ['lib/sandbox-policy.mjs', 'lib/sandbox-scan.mjs']);
  const extension = source['extensions/sandbox.ts'];
  assert.match(source['lib/sandbox-scan.mjs'], /buildRuntimeConfig\([^;]*\bobserved\b/);
  assert.match(extension, /observed = scan\.observed/);
  assert.match(extension, /\bsameLook\([^)]*\bobserved\)/);
  // What a look finds is passed along, never kept in the module between two calls.
  for (const part of RULES) assert.doesNotMatch(source[part], /^(?:export )?(?:const \w+ = (?:\/\*\*[^\n]*?\*\/ )?new (?:Map|Set|WeakMap)\(|let )/m, part);
});

// sandbox-policy.mjs held six things in 50 KB. What it puts together now lies
// in modules of its own, which know nothing of it: each can be read and tested
// alone.
test('the sandbox rules are split by what they are about', () => {
  for (const part of RULES.slice(1)) assert.doesNotMatch(source[part], /sandbox-policy\.mjs['"]/, `${part} does not use what is made of it`);
});

// The doctor must work when the sandbox engine does not: it loads
// sandbox-state.mjs, which checks the engine's patch, inside a try. So nothing
// it imports at its top may lead there. sandbox-policy.mjs is on that way,
// which is why writeRoots is not in write-roots.mjs, beside effectiveWriteRoots.
test('the doctor does not load the sandbox engine through its imports', () => {
  const imports = (/** @type {string} */ file) => [...source[file].matchAll(/^import [^;]*? from ['"]\.\/([\w-]+\.mjs)['"]/gm)].map(match => `lib/${match[1]}`);
  const reached = new Set(['lib/doctor.mjs']);
  for (const file of reached) for (const next of imports(file)) reached.add(next);
  for (const file of reached) assert.doesNotMatch(file, /lib\/pi-(?:session|credentials|tools)\.mjs/);
  assert.ok(reached.has('lib/sandbox-policy.mjs') && !reached.has('lib/sandbox-state.mjs'), [...reached].join(' '));
});

// A secret file is allowed per tool, under a key made of both. How that key
// is written was spelled out where it was made and in three places that took it apart.
test('only exceptions.mjs writes and reads the key of a secret-file allowance', () => {
  assert.deepEqual(using(/\$\{tool\}:|\b(?:key|value)\.(?:slice|indexOf|replace|split)\([^)\n]*':'/), ['lib/exceptions.mjs']);
});

// A saved profile is rebuilt in one way (materializeProfile). The launcher did
// by hand what applyMode does, and both read the file twice to learn whether
// it parsed. policy.mjs reconciles too, to work out the policy in force: it
// writes nothing. exceptions.mjs changes one entry, and never in a file that
// does not parse (tested in grant-regression). Both read it with readJsonChecked.
test('a saved profile is rebuilt in one place, and never written without knowing that it parsed', () => {
  assert.deepEqual(using(/\breconcileSandbox\(/), ['lib/mode.mjs', 'lib/policy.mjs', 'lib/profiles.mjs']);
  assert.deepEqual(using(/resolveProfileSymlinks\(reconcileSandbox\(/), ['lib/mode.mjs']);
  assert.deepEqual(using(/\breadJsonChecked\(/), ['lib/exceptions.mjs', 'lib/mode.mjs', 'lib/settings.mjs']);
});

// pi folds a later change of the system prompt into its beginning, and a model
// server that caches what it has read then reads the whole conversation again:
// nine minutes for one added folder. What changes in a session goes into a
// message (foldersMessage, instructionsUpdate). What pi gives an extension to
// change the prompt carries this word in its name. One file names it: it hands
// pi's options for a run and pi's rendering of them to instructionsUpdate,
// which puts back the instructions the conversation has. Not seen here: what
// that function does with the options (test/project-instructions.test.mjs
// runs it against pi's own prompt code), a handler that rewrites a request on
// its way out (provider.ts only sets Glimmer’s template date), and the
// tools, which are part of the prompt and change with the mode (web.ts).
test('only the instructions extension refers to the system prompt', () => {
  assert.deepEqual(using(/systemPrompt/i), ['extensions/instructions.ts']);
});

// Open for writing in every profile, and skipped where folders are added.
test('the temp folders are named in one place', () => {
  assert.deepEqual(using(/['"]\/private\/tmp['"]/), ['lib/profiles.mjs']);
});
