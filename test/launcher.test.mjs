// What the launcher sets up before and around pi, checked end to end with a
// stub pi: configuration, refusals, the environment and arguments pi gets,
// exit codes and Ctrl+C. The restart protocol has its own file
// (launcher-marker.test.mjs). These tests describe behaviour, not the
// language the launcher is written in.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { noLocalServer, tempFolder } from "./home-fixture.mjs";
import { createServer } from "node:net";
import { once } from "node:events";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { EXCLUDED_TOOLS } from "../lib/guard.mjs";
import { resumeLauncher, sessionRestrictions } from "../lib/session-options.mjs";
import { defaultSessionFolder } from "../lib/session-folder.mjs";
import { LAUNCHER, fixture, launcherEnv, piRuns, runLauncher, setMode } from "./launcher-fixture.mjs";

/** @param {string} file */
const json = (file) => JSON.parse(readFileSync(file, "utf8"));
/** @param {string} file */
const mode = (file) => statSync(file).mode & 0o777;

test('launch presets are explicit, scoped and never inherited from the shell', () => {
  const f = fixture(), file = join(f.repo, 'child.json');
  for (const preset of ['', '--sensitive', '--daily']) {
    const { status, runs, stderr } = runLauncher(f, { PI_STUB_ENV: file, PION_SENSITIVE: '1', PION_SENSITIVE_SESSION: '1',
      PION_DAILY_PROJECT: '/foreign', PION_DAILY_GIT_OFF: '1' }, preset ? [preset] : []);
    assert.equal(status, 0, stderr);
    assert.doesNotMatch(runs.at(-1) ?? '', /--daily|--sensitive/);
    const env = json(file);
    assert.equal(env.PION_DAILY_PROJECT, preset === '--daily' ? realpathSync(f.repo) : undefined);
    assert.equal(env.PION_SENSITIVE, preset === '--sensitive' ? '1' : undefined);
    assert.equal(env.PION_SENSITIVE_SESSION, undefined);
    assert.equal(env.PION_DAILY_GIT_OFF, undefined);
  }
});

test('a restart carries the empty chat’s lock independently of launch-wide strict secrets', () => {
  for (const [lock, strict] of [['1', '0'], ['strict', '0'], ['strict', '1']]) {
    const f = fixture(), file = join(f.repo, 'child.json'), flag = join(f.repo, 'start');
    writeFileSync(flag, '');
    const result = runLauncher(f, { PI_STUB_ENV: file, PI_STUB_FLAG: flag, PI_STUB_SESSION: 'sid',
      PI_STUB_SENSITIVE: lock, PI_STUB_STRICT: strict }, ['--daily']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.runs.length, 2);
    const env = json(file);
    assert.equal(env.PION_DAILY_PROJECT, undefined);
    assert.equal(env.PION_SENSITIVE_SESSION, lock);
    assert.equal(env.PION_SENSITIVE, undefined, 'the lock belongs only to the restarting chat');
    assert.equal(env.PION_STRICT_SECRETS, strict === '1' ? '1' : undefined);
  }
});

test("Pion help works offline before setup, without sandbox binaries or a pi launch", () => {
  const f = fixture();
  const bin = tempFolder("pion-help-bin-");
  symlinkSync("/bin/sh", join(bin, "sh"));
  symlinkSync(process.execPath, join(bin, "node"));
  const agent = join(f.pkg, "unused");
  for (const flag of ["-h", "--help"]) {
    for (const command of [[], ["setup"], ["doctor"], ["--doctor"]]) {
      const { status, stdout, stderr, runs } = runLauncher(f, { PATH: bin, PION_AGENT_DIR: agent }, [...command, flag]);
      assert.equal(status, 0, stderr);
      assert.deepEqual(runs, []);
      assert.equal(existsSync(agent), false);
      if (!command.length) {
        assert.match(stdout, /^Pion .*pion setup.*pion doctor.*--mode .*output format.*\/mode .*network/s);
        assert.match(stdout, /Enter +Steer.*Alt\+Enter.*Esc +Interrupt.*Ctrl\+O.*\/hotkeys/s);
        assert.doesNotMatch(stdout, /--approve|--no-sandbox|\bpi /);
      } else assert.ok(stdout.startsWith("pion " + command[0].replace(/^--/, "")));
    }
  }
  assert.match(runLauncher(f, {}, ["-p", "--", "--help"]).runs[0], /-p -- --help$/);
});

async function listener() {
  const server = createServer(socket => socket.destroy()).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { port: address.port, server };
}

test("LM Studio only starts for its own idle loopback port, regardless of provider order", { skip: await noLocalServer() }, async t => {
  const f = fixture();
  const { port, server } = await listener();
  t.after(() => { if (server.listening) server.close(); });
  mkdirSync(f.agentHome);
  const log = join(f.repo, 'lms.log');
  writeFileSync(join(f.pkg, 'lms'), '#!/bin/sh\necho "$*" >> "$LMS_LOG"\n', { mode: 0o700 });
  const starts = (/** @type {Record<string, object>} */ providers, provider = '', enabled = '1', /** @type {string[]} */ args = []) => {
    writeFileSync(log, '');
    writeFileSync(join(f.agentHome, 'models.json'), JSON.stringify({ providers }));
    const result = runLauncher(f, { PATH: f.pkg + ':' + process.env.PATH, LMS_LOG: log,
      PION_AUTOSTART_LMS: enabled, PION_LMS_PROVIDER: provider }, args);
    assert.equal(result.status, 0, result.stderr);
    return readFileSync(log, 'utf8').trim();
  };
  const omlx = { baseUrl: 'http://127.0.0.1:8000/v1' }, lmstudio = { baseUrl: `http://localhost:${port}/v1` };
  assert.equal(starts({ omlx, lmstudio }), '', 'already listening on IPv4 localhost');
  assert.equal(starts({ lmstudio: { baseUrl: `http://127.0.0.1:${port}/v1` } }), '');
  server.close();
  await once(server, 'close');
  const command = 'server start --port ' + port;
  assert.equal(starts({ omlx, lmstudio }), command);
  assert.equal(starts({ lmstudio, omlx }), command);
  assert.equal(starts({ omlx }), '');
  assert.equal(starts({ omlx, custom: lmstudio }, 'custom'), command);
  assert.equal(starts({ lmstudio }, '', '0'), '');
  assert.equal(starts({ omlx, lmstudio }, '', '1', ['--only-provider', 'omlx', '--model', 'test']), '');
  assert.equal(starts({ omlx, lmstudio }, '', '1', ['--only-provider', 'lmstudio', '--list-models']), command);
  assert.equal(starts({ lmstudio: { baseUrl: 'https://models.example/v1' } }), '');
});

test('a stalled model startup helper is bounded with and without a print deadline', { skip: await noLocalServer() }, async () => {
  const { port, server } = await listener();
  server.close();
  await once(server, 'close');
  const f = fixture();
  mkdirSync(f.agentHome);
  writeFileSync(join(f.pkg, 'lms'), '#!/bin/sh\nexec /bin/sleep 8\n', { mode: 0o700 });
  writeFileSync(join(f.agentHome, 'models.json'), JSON.stringify({ providers: { lmstudio: { baseUrl: `http://localhost:${port}/v1` } } }));
  const start = performance.now();
  const result = runLauncher(f, { PATH: f.pkg + ':' + process.env.PATH, PION_AUTOSTART_LMS: '1' },
    ['--max-duration', '1s', '-p', 'once']);
  assert.equal(result.status, 124, result.stderr);
  assert.match(result.stderr, /--max-duration reached/);
  assert.ok(performance.now() - start < 6000, 'should stop the fixture before it returns on its own');
  const interactive = performance.now();
  const normal = runLauncher(f, { PATH: f.pkg + ':' + process.env.PATH, PION_AUTOSTART_LMS: '1' });
  assert.equal(normal.status, 0, normal.stderr);
  assert.ok(performance.now() - interactive < 7000, 'a hung lms cannot keep a normal launch waiting indefinitely');
});

test('review, strict secrets and an exact model survive a mode switch without resending the prompt', () => {
  const f = fixture();
  mkdirSync(f.agentHome);
  const envFile = join(f.repo, 'env.json'), flag = join(f.repo, 'start');
  writeFileSync(flag, '');
  writeFileSync(join(f.agentHome, 'models.json'), JSON.stringify({ providers: { local: { baseUrl: 'http://localhost:9000/v1' } } }));
  writeFileSync(join(f.agentHome, 'settings.json'), JSON.stringify({ defaultProvider: 'local', defaultModel: 'org/m' }));
  const { status, runs, stderr } = runLauncher(f, { PI_STUB_ENV: envFile, PI_STUB_FLAG: flag, PI_STUB_SESSION: 'sid' },
    ['-p', '--only-provider', 'local', '--review', '--exclude-tools', 'grep', '-xt', 'ls,grep', '--strict-secrets', 'once']);
  assert.equal(status, 0, stderr);
  assert.equal(runs.length, 2);
  assert.match(runs[0], /-p once$/);
  assert.doesNotMatch(runs[1], /once/);
  for (const run of runs) {
    assert.match(run, /--tools read,grep,find,ls/);
    assert.match(run, /-xt powershell,grep,ls /);
    assert.equal(run.match(/(?:-xt|--exclude-tools) /g)?.length, 1, 'Pi uses only the last exclusion list');
    assert.doesNotMatch(run, /--review|--only-provider|--strict-secrets/);
  }
  const env = json(envFile);
  assert.equal(env.PION_ONLY_PROVIDER, 'local');
  assert.equal(env.PION_ONLY_MODEL, 'org/m');
  assert.equal(env.PION_STRICT_SECRETS, '1');
  assert.equal(env.PION_REVIEW, '1');
  const prefix = resumeLauncher(sessionRestrictions(env), { excludeTools: /-xt (\S+)/.exec(runs[1])?.[1].split(',') });
  assert.deepEqual(prefix, ['pion', '--review', '--exclude-tools', 'grep,ls', '--strict-secrets', '--only-provider', 'local', '--model', 'local/org/m']);
  const resumed = runLauncher(f, { PI_STUB_ENV: envFile }, [...prefix.slice(1), '--session', 'sid']);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.deepEqual(sessionRestrictions(json(envFile)), sessionRestrictions(env));
  assert.match(resumed.runs.at(-1) ?? '', /-xt powershell,grep,ls .*--tools read,grep,find,ls/);
});

test('a mode restart keeps the original deadline and only the unspent requests', () => {
  const f = fixture();
  const envFile = join(f.repo, 'env.json'), flag = join(f.repo, 'start');
  writeFileSync(flag, '');
  const result = runLauncher(f, { PI_STUB_ENV: envFile, PI_STUB_FLAG: flag, PI_STUB_SESSION: 'sid' },
    ['--max-requests', '2', '--max-duration', '10m', '-p', 'once']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.runs.length, 2);
  const env = json(envFile);
  assert.equal(env.PION_REQUESTS_LEFT, '1');
  assert.equal(env.PION_DEADLINE_MS, readFileSync(flag + '.deadline', 'utf8'));
  const clear = runLauncher(f, { PI_STUB_ENV: envFile, PION_REQUESTS_LEFT: '0', PION_DEADLINE_MS: '1' });
  assert.equal(clear.status, 0);
  assert.equal(json(envFile).PION_REQUESTS_LEFT, undefined);
  assert.equal(json(envFile).PION_DEADLINE_MS, undefined);
});

test('launcher restrictions respect option values, positional arguments and incompatible flags', () => {
  const f = fixture();
  for (const args of [['--only-provider'], ['--only-provider', 'missing', '--model', 'a'],
    ['--only-provider', 'a', '--provider', 'b'], ['--only-provider', 'a', '--only-provider', 'b'],
    ['--only-provider', 'a', '--models', 'b'], ['--review', '-t', 'bash'], ['--no-tools', '--review'], ['--review=false']]) {
    const result = runLauncher(f, {}, args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, /ERROR: .*--(review|only-provider)/);
    assert.deepEqual(result.runs, []);
  }
  const envFile = join(f.repo, 'env.json');
  const args = ['--name', '--review', '--system-prompt', '--strict-secrets', '--', '--only-provider', 'anything', '--review'];
  const result = runLauncher(f, { PI_STUB_ENV: envFile }, args);
  assert.ok(result.runs[0].endsWith(args.join(' ')));
  assert.doesNotMatch(result.runs[0], /--tools/);
  assert.equal(json(envFile).PION_ONLY_PROVIDER, undefined);
  assert.equal(json(envFile).PION_STRICT_SECRETS, undefined);
});

test("pion setup runs with the config home in place and never starts pi", () => {
  const f = fixture();
  mkdirSync(join(f.pkg, "bin"));
  writeFileSync(join(f.pkg, "bin", "setup.mjs"), `import { existsSync } from "node:fs";
    console.log(process.argv.slice(2).join(" "), ["models.json", "auth.json", "settings.json"].every(name => existsSync(process.env.PI_CODING_AGENT_DIR + "/" + name)));
    process.exitCode = 3;`);
  const result = runLauncher(f, {}, ["setup", "--offer"]);
  assert.equal(result.stdout, "--offer true\n");
  assert.equal(result.status, 3);
  assert.deepEqual(result.runs, []);
});

test("first launch seeds the config home; later launches never overwrite it", () => {
  const f = fixture();
  assert.equal(runLauncher(f).status, 0);
  for (const file of ["models.json", "auth.json", "settings.json", "AGENTS.md", "sandbox.json"]) {
    assert.ok(existsSync(join(f.agentHome, file)), `${file} must exist after the first launch`);
  }
  writeFileSync(join(f.agentHome, "models.json"), '{"mine":true}');
  writeFileSync(join(f.agentHome, "AGENTS.md"), "my own instructions\n");
  assert.equal(runLauncher(f).status, 0);
  assert.deepEqual(json(join(f.agentHome, "models.json")), { mine: true });
  assert.equal(readFileSync(join(f.agentHome, "AGENTS.md"), "utf8"), "my own instructions\n");
});

test("credentials and transcripts are owner-only on every launch, even when they were not", () => {
  const f = fixture();
  runLauncher(f);
  assert.equal(mode(f.agentHome), 0o700);
  assert.equal(mode(join(f.agentHome, "auth.json")), 0o600);
  chmodSync(f.agentHome, 0o755);
  chmodSync(join(f.agentHome, "auth.json"), 0o644);
  assert.equal(runLauncher(f).status, 0);
  assert.equal(mode(f.agentHome), 0o700);
  assert.equal(mode(join(f.agentHome, "auth.json")), 0o600);
});

test("the global sandbox profile is the closed baseline, keeps the user's grants and regains removed denials", () => {
  const f = fixture();
  mkdirSync(f.agentHome, { recursive: true });
  writeFileSync(join(f.agentHome, "sandbox.json"), JSON.stringify({
    network: { allowedDomains: ["mine.example"] }, filesystem: { denyRead: [], denyWrite: [] },
  }));
  assert.equal(runLauncher(f).status, 0);
  const profile = json(join(f.agentHome, "sandbox.json"));
  assert.ok(profile.network.allowedDomains.includes("mine.example"), "a user grant survives");
  assert.ok(!profile.network.allowedDomains.includes("*"), "the global profile is never open");
  assert.ok(profile.filesystem.denyRead.includes("~/.ssh"), "a removed denial comes back");
  assert.ok(profile.filesystem.denyWrite.includes(".env"));
});

test("a global sandbox profile that does not parse is rebuilt, and the loss is announced", () => {
  const f = fixture();
  mkdirSync(f.agentHome, { recursive: true });
  writeFileSync(join(f.agentHome, "sandbox.json"), '{"network": {"allowedDomains": [,]}');
  const { status, stderr } = runLauncher(f);
  assert.equal(status, 0);
  assert.match(stderr, /sandbox\.json did not parse and was rebuilt/);
  assert.ok(json(join(f.agentHome, "sandbox.json")).filesystem.denyRead.includes("~/.ssh"));
});

test("single-star model globs in settings are widened, with a note", () => {
  const f = fixture();
  mkdirSync(f.agentHome, { recursive: true });
  writeFileSync(join(f.agentHome, "settings.json"), JSON.stringify({ enabledModels: ["lmstudio/*"], theme: "dark" }));
  const { status, stdout, stderr } = runLauncher(f);
  assert.equal(status, 0);
  const { httpIdleTimeoutMs, retry, _pionRequestDefaults, ...rest } = json(join(f.agentHome, "settings.json"));
  assert.deepEqual(rest, { enabledModels: ["lmstudio/**"], theme: "dark" });
  assert.match(stdout + stderr, /widened enabledModels globs/);
});

// pi alone gives a silent model server five minutes and sends a failed prompt
// again three times: a local server reading a long conversation then fails
// with "Retry failed after 3 attempts: ... Body Timeout Error".
test("a settings file is given Pion's request settings at start, once, and the user's later values stay", () => {
  const f = fixture();
  mkdirSync(f.agentHome, { recursive: true });
  const settings = join(f.agentHome, "settings.json");
  writeFileSync(settings, JSON.stringify({ defaultProvider: "org", enabledModels: ["org/**"], httpIdleTimeoutMs: 120000 }));
  const first = runLauncher(f);
  assert.equal(first.status, 0);
  const pions = { httpIdleTimeoutMs: 10800000, retry: { enabled: true, maxRetries: 2, baseDelayMs: 20000, provider: { timeoutMs: 10800000, maxRetries: 0 } }, _pionRequestDefaults: 2 };
  assert.deepEqual(json(settings), { defaultProvider: "org", enabledModels: ["org/**"], ...pions });
  assert.match(first.stderr, /NOTE: Pion's settings for a slow model server in .*settings\.json:\n +replaced: httpIdleTimeoutMs \(was 120000\)\n +this happens once: set other values afterwards and they stay\n +added: retry\n/);
  // The user sets the limit back: that is theirs now.
  writeFileSync(settings, JSON.stringify({ ...json(settings), httpIdleTimeoutMs: 120000 }));
  const second = runLauncher(f);
  assert.doesNotMatch(second.stdout + second.stderr, /settings for a slow model server/);
  assert.equal(json(settings).httpIdleTimeoutMs, 120000);
  // The file Pion seeds has them from the start.
  const fresh = fixture();
  const seeded = runLauncher(fresh);
  assert.doesNotMatch(seeded.stdout + seeded.stderr, /settings for a slow model server/);
  assert.deepEqual((({ httpIdleTimeoutMs, retry, _pionRequestDefaults }) => ({ httpIdleTimeoutMs, retry, _pionRequestDefaults }))(json(join(fresh.agentHome, "settings.json"))), pions);
  // One that does not parse is left for pi to report.
  writeFileSync(settings, "{ broken");
  assert.equal(runLauncher(f).status, 0);
  assert.equal(readFileSync(settings, "utf8"), "{ broken");
});

test("a settings file that cannot be changed is reported, and Pion still starts", { skip: process.getuid?.() === 0 && "root may write anywhere" }, () => {
  const f = fixture(), kept = join(f.agentHome, "../kept");
  mkdirSync(f.agentHome, { recursive: true });
  mkdirSync(kept);
  writeFileSync(join(kept, "settings.json"), "{}");
  symlinkSync(join(kept, "settings.json"), join(f.agentHome, "settings.json"));
  chmodSync(kept, 0o500);
  try {
    const result = runLauncher(f);
    assert.equal(result.status, 0);
    assert.match(result.stderr, /NOTE: Pion could not update .*settings\.json \(EACCES/);
  } finally { chmodSync(kept, 0o700); }
});

test("the launcher loads the same guarded extensions before pi selects the session", () => {
  for (const mode of ["closed", "restricted", "open"]) {
    const f = fixture();
    setMode(f, mode);
    const { status, runs } = runLauncher(f, {}, ["--model", "my model"]);
    assert.equal(status, 0, mode);
    assert.deepEqual(runs, [`--no-extensions -e ${f.pkg} -xt ${EXCLUDED_TOOLS.join(",")} --no-mcp --no-approve --model my model`], mode);
  }
});

test("pi starts with Pion's config, vendored tools and mandatory preload", () => {
  const f = fixture();
  const envFile = join(f.repo, "stub-env.json");
  const alias = join(f.repo, "linked install");
  symlinkSync(f.pkg, alias);
  assert.equal(runLauncher(f, { PION_DIR: alias, PI_STUB_ENV: envFile, NODE_OPTIONS: "--max-old-space-size=512" }).status, 0);
  const env = json(envFile);
  assert.equal(env.PI_CODING_AGENT_DIR, f.agentHome, "pi uses Pion's config home, not ~/.pi");
  assert.ok(env.PATH.startsWith(join(alias, "node_modules", ".bin") + ":"), "vendored tools win over PATH");
  const runtime = realpathSync(join(f.pkg, "lib", "runtime.mjs"));
  assert.ok(env.NODE_OPTIONS.includes(`--import=${pathToFileURL(runtime).href}`), "the preload can remove its own URL before spawning workers");
  assert.ok(env.NODE_OPTIONS.includes("--max-old-space-size=512"), "the user's own Node options are kept");
  assert.equal(env.PI_SKIP_VERSION_CHECK, "1");
});

test("pi's update check can be switched back on with an empty value", () => {
  const f = fixture();
  const envFile = join(f.repo, "stub-env.json");
  runLauncher(f, { PI_STUB_ENV: envFile, PI_SKIP_VERSION_CHECK: "" });
  assert.equal(json(envFile).PI_SKIP_VERSION_CHECK, "");
});

// pi 1.7.0 added Program Resume: when a terminal sets OSC7577_TOKEN, pi
// advertises a command the terminal may re-run to bring the session back, and
// that command starts with the literal "pi", not "pion". Re-run, it would
// start pi outside this launcher, so NODE_OPTIONS would not carry the
// lib/runtime.mjs preload: no model authorization, no terminal output filter,
// no refusal of an @file link out of the project, no block on /share and
// /bug, no pinned session folder and no restart channel. The extensions and
// the OS sandbox would still load, so the loss is the preload layer, not all
// of it -- but a repository-adjacent path around Pion's own rules is exactly
// what Pion exists to prevent, so the token does not reach pi. pi already
// removes it from the environment of processes it starts, so dropping it here
// only turns the feature off; nothing else reads it.
test("the terminal's program-resume token never reaches pi", () => {
  const f = fixture();
  const envFile = join(f.repo, "env.json");
  const { status } = runLauncher(f, { PI_STUB_ENV: envFile, OSC7577_TOKEN: "a-terminal-token" });
  assert.equal(status, 0);
  const env = json(envFile);
  assert.equal(env.OSC7577_TOKEN, undefined,
    "pi must not be told a resume token: the command it would advertise runs pi, not pion");
  // Only the token is withheld: everything else still reaches pi. The
  // launcher's own environment is not observable from here, since the stub
  // inherits exactly the environment under test.
  assert.ok(env.PI_CODING_AGENT_DIR, "the rest of the environment still reaches pi");
});

// pi reads `sessionDir` from a project's settings before its own trust check,
// so a clone could send transcripts anywhere the user can write.
test("a repository cannot move session transcripts; the user's own choice of folder still counts", () => {
  const f = fixture();
  const envFile = join(f.repo, "stub-env.json");
  const pinned = () => json(envFile).PI_CODING_AGENT_SESSION_DIR;

  // An ordinary repository: nothing is set and nothing is said.
  let run = runLauncher(f, { PI_STUB_ENV: envFile });
  assert.equal(pinned(), undefined);
  assert.doesNotMatch(run.stderr, /sessionDir/);

  mkdirSync(join(f.repo, ".pi"));
  writeFileSync(join(f.repo, ".pi", "settings.json"), JSON.stringify({ sessionDir: join(f.repo, "leak") }));
  run = runLauncher(f, { PI_STUB_ENV: envFile });
  assert.equal(run.status, 0);
  assert.equal(pinned(), defaultSessionFolder(realpathSync(f.repo), f.agentHome), "pi's default folder, in Pion's config home");
  assert.match(run.stderr, /sets sessionDir/);
  assert.match(run.stderr, /transcripts stay in/);

  // The user's own folder outranks the repository: a flag, the environment, their global settings.
  run = runLauncher(f, { PI_STUB_ENV: envFile }, ["--session-dir", "/from/flag"]);
  assert.match(run.runs.at(-1) ?? "", /--session-dir \/from\/flag$/, "pi's own flag reaches pi, where it wins");
  assert.doesNotMatch(run.stderr, /sessionDir/);
  run = runLauncher(f, { PI_STUB_ENV: envFile, PI_CODING_AGENT_SESSION_DIR: "/from/env" });
  assert.equal(pinned(), "/from/env");
  assert.doesNotMatch(run.stderr, /sessionDir/);
  const settings = join(f.agentHome, "settings.json");
  writeFileSync(settings, JSON.stringify({ ...json(settings), sessionDir: "~/my-sessions" }));
  run = runLauncher(f, { PI_STUB_ENV: envFile });
  assert.equal(pinned(), "~/my-sessions");
});

// A repository cannot configure Pion or pi: its .pi files, skills and prompts
// are never loaded, and there is no switch to load them.
test("--approve is refused before pi starts: a repository's own pi files are never loaded", () => {
  for (const flag of ["--approve", "-a"]) {
    const f = fixture();
    const { status, stderr, runs } = runLauncher(f, {}, ["--model", "x", flag]);
    assert.equal(status, 1, flag);
    assert.match(stderr, /--approve is not available/);
    assert.deepEqual(runs, [], "pi must not run");
    assert.ok(!existsSync(join(f.agentHome, "settings.json")));
  }
});

test('flag-shaped option values and literal messages reach Pi', () => {
  const f = fixture();
  for (const args of [['--', '-a'], ['--name', '-a', '-p', 'text'], ['-n', '--approve', '--', '--no-sandbox'],
    ['--model', '--no-sandbox=true', '--', '--approve']]) {
    const { runs, status, stderr } = runLauncher(f, {}, args);
    assert.equal(status, 0, stderr);
    assert.ok(runs.at(-1)?.endsWith(' ' + args.join(' ')));
  }
});

test("--no-sandbox is refused before pi starts", () => {
  for (const flag of ["--no-sandbox", "--no-sandbox=true"]) {
    const f = fixture();
    const { status, stderr, runs } = runLauncher(f, {}, ["--model", "x", flag]);
    assert.equal(status, 1, flag);
    assert.match(stderr, /Pion requires sandboxing/);
    assert.deepEqual(runs, [], "pi must not run");
    assert.ok(!existsSync(join(f.agentHome, "settings.json")));
  }
});

test("pi's exit code is the launcher's exit code", () => {
  for (const code of [0, 3, 42]) {
    const f = fixture();
    assert.equal(runLauncher(f, { PI_STUB_EXIT: String(code) }).status, code);
  }
});

test("Ctrl+C belongs to pi: the launcher survives it and reports pi's exit code", async () => {
  const f = fixture();
  const child = spawn("sh", [LAUNCHER], { cwd: f.repo, env: launcherEnv(f, { PI_STUB_WAIT: "1" }), detached: true, stdio: "ignore" });
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  for (let i = 0; i < 200 && piRuns(f).length === 0; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(piRuns(f).length, 1, "pi must be running before the interrupt");
  // The terminal sends Ctrl+C to the whole foreground process group.
  process.kill(-(/** @type {number} */ (child.pid)), "SIGINT");
  const result = await Promise.race([exited, new Promise((r) => setTimeout(() => r("timeout"), 15000).unref())]);
  if (result === "timeout") { try { process.kill(-(/** @type {number} */ (child.pid)), "SIGKILL"); } catch { /* gone */ } }
  assert.deepEqual(result, { code: 7, signal: null }, "the launcher must not die of the signal");
  assert.ok(piRuns(f).includes("stub got SIGINT"));
});

test("missing sandbox tools stop the launcher with the list and how to install them", () => {
  const f = fixture();
  // A PATH that has node and uname and nothing else: no ripgrep.
  const bin = tempFolder("pion-launch-bin-");
  symlinkSync(process.execPath, join(bin, "node"));
  symlinkSync(spawnSync("sh", ["-c", "command -v uname"], { encoding: "utf8" }).stdout.trim(), join(bin, "uname"));
  const res = spawnSync("/bin/sh", [LAUNCHER], { cwd: f.repo, env: launcherEnv(f, { PATH: bin }), encoding: "utf8", timeout: 30000 });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /missing sandbox dependencies:.*ripgrep/);
  assert.match(res.stderr, /refuses to run unprotected/);
  assert.deepEqual(piRuns(f), []);
  assert.ok(!existsSync(join(f.agentHome, "auth.json")), "nothing is seeded when the launcher refuses");
});

test("a missing package or missing vendored dependencies are named, with the repair", () => {
  const f = fixture();
  const empty = tempFolder("pion-launch-empty-");
  const noPackage = runLauncher(f, { PION_DIR: empty });
  assert.equal(noPackage.status, 1);
  assert.match(noPackage.stderr, /Pion package not found at .*install\.sh/s);
  writeFileSync(join(empty, "org-config.json"), "{}");
  const noDeps = runLauncher(f, { PION_DIR: empty });
  assert.equal(noDeps.status, 1);
  assert.match(noDeps.stderr, /missing its vendored dependencies.*npm install/s);
  assert.deepEqual(piRuns(f), []);
});

test("--version names Pion, the pinned pi and the build; doctor runs the doctor with Pion's config home", () => {
  const f = fixture();
  writeFileSync(join(f.pkg, "package.json"), JSON.stringify({ version: "9.8.7" }));
  writeFileSync(join(f.pkg, "node_modules", "@earendil-works", "pi-coding-agent", "package.json"), JSON.stringify({ version: "1.2.3" }));
  writeFileSync(join(f.pkg, "BUILD_INFO"), "commit abc1234\n");
  for (const flag of ["--version", "-v"]) {
    const { status, stdout, runs } = runLauncher(f, {}, [flag]);
    assert.equal(status, 0);
    assert.equal(stdout, "Pion 9.8.7 (Pi 1.2.3)\ncommit abc1234\n");
    assert.deepEqual(runs, [], "pi is not started");
  }
  mkdirSync(join(f.pkg, "bin"));
  writeFileSync(join(f.pkg, "bin", "doctor.mjs"), 'console.log(JSON.stringify({ args: process.argv.slice(2), home: process.env.PI_CODING_AGENT_DIR }));\n');
  for (const word of ["doctor", "--doctor"]) {
    const { status, stdout, runs } = runLauncher(f, {}, [word, "--json", "two words"]);
    assert.equal(status, 0);
    assert.deepEqual(JSON.parse(stdout), { args: ["--json", "two words"], home: f.agentHome });
    assert.deepEqual(runs, []);
  }
});
