// The Pion launcher: everything between typing `pion` and pi running, in one
// process. bin/pion is a shell shim that checks Node and hands over to main().
//
// Plain `pi` stays vanilla (~/.pi/agent); `pion` uses its own ~/.pion/agent, so
// what you installed into your personal pi never reaches the sandboxed
// harness, and Pion never touches your pi config.
import { spawn, spawnSync } from 'node:child_process';
import { accessSync, chmodSync, constants, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { constants as osConstants } from 'node:os';
import { pathToFileURL } from 'node:url';
import { EXCLUDED_TOOLS } from './guard.mjs';
import { loadEndpoints } from './endpoints.mjs';
import { effectiveMode, materializeProfile, searchEnabled } from './mode.mjs';
import { projectStatePath } from './paths.mjs';
import { restartArgIndices } from './restart-args.mjs';
import { SESSION_DIR_ENV, pinnedSessionFolder } from './session-folder.mjs';
import { refreshNotes, refreshRequestSettings, widenModelGlobs } from './settings.mjs';

class LauncherError extends Error {}
const say = (/** @type {string[]} */ ...lines) => process.stderr.write(lines.join('\n') + '\n');

/** @param {string} name whether an executable of this name is on PATH */
function onPath(name) {
  return (process.env.PATH ?? '').split(delimiter).some(dir => {
    try { accessSync(join(dir, name), constants.X_OK); return true; } catch { return false; }
  });
}

/** @param {string} pionDir */
function printVersion(pionDir) {
  const version = (/** @type {string} */ dir) => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version;
  console.log(`Pion ${version(pionDir)} (Pi ${version(join(pionDir, 'node_modules/@earendil-works/pi-coding-agent'))})`);
  const build = join(pionDir, 'BUILD_INFO');
  if (existsSync(build)) process.stdout.write(readFileSync(build, 'utf8'));
}

/** Report missing sandbox binaries before starting pi. Runtime initialization
 * also fails closed if isolation cannot be established. */
function requireSandboxTools() {
  const linux = process.platform === 'linux';
  const missing = [['rg', 'ripgrep'], ...(linux ? [['bwrap', 'bubblewrap'], ['socat', 'socat']] : [])]
    .filter(([binary]) => !onPath(binary)).map(([, pkg]) => pkg);
  if (!missing.length) return;
  throw new LauncherError([
    `ERROR: missing sandbox dependencies: ${missing.join(' ')}`,
    '       The sandbox cannot start without them, and pion refuses to run unprotected.',
    ...(linux ? [
      `       Install these packages with your distro's package manager (apt/dnf/...): ${missing.join(' ')}`,
      '       (RHEL UBI containers: bubblewrap needs the CentOS Stream repo: see docs/reference.md, Platform notes.)',
    ] : ['       Install with: brew install ripgrep']),
  ].join('\n'));
}

/** pi and the sandbox runtime are vendored: pion runs its own pinned copies,
 * never whatever is on PATH. Returns pi's MODULAR entry (dist/cli.js), never
 * the .bin/pi shim: that is pi's bundled CLI with private copies of
 * ModelRuntime, which lib/runtime.mjs cannot patch — under it, model
 * authorization silently did nothing. runtime.mjs refuses any other entry.
 * @param {string} pionDir */
function requirePackage(pionDir) {
  if (!existsSync(join(pionDir, 'org-config.json'))) {
    throw new LauncherError(`ERROR: Pion package not found at ${pionDir}. Re-run 'sh install.sh' from a Pion checkout.`);
  }
  const piCli = join(pionDir, 'node_modules/@earendil-works/pi-coding-agent/dist/cli.js');
  if (!existsSync(piCli) || !existsSync(join(pionDir, 'node_modules/@anthropic-ai/sandbox-runtime'))) {
    throw new LauncherError([
      `ERROR: ${pionDir} is missing its vendored dependencies.`,
      "       Installed runtime: re-run 'sh install.sh' from a Pion checkout.",
      "       Dev checkout ($PION_DIR): run 'npm install' in it first.",
    ].join('\n'));
  }
  return piCli;
}

/** Pion's own config home. Missing scaffolds are seeded, never overwritten:
 * without models.json Pion registers no endpoints and pi falls back to its
 * built-in provider catalog, where a stray GEMINI_API_KEY in the environment
 * would route sessions to an external provider.
 * @param {string} pionDir @param {string} agentDir */
function prepareConfigHome(pionDir, agentDir) {
  mkdirSync(agentDir, { recursive: true });
  for (const file of ['models.json', 'auth.json', 'settings.json', 'AGENTS.md']) {
    if (!existsSync(join(agentDir, file))) copyFileSync(join(pionDir, 'templates/agent', file), join(agentDir, file));
  }
  // auth.json holds the real org API key, and session transcripts live in this
  // folder: owner-only, on every launch (a copy inherits the umask).
  chmodSync(agentDir, 0o700);
  chmodSync(join(agentDir, 'auth.json'), 0o600);

  // `lmstudio/*` never crosses a `/`, so namespaced model ids fell out of
  // scope and sessions started on the wrong model. Idempotent.
  try {
    if (widenModelGlobs(join(agentDir, 'settings.json'))) {
      say('NOTE: widened enabledModels globs to "provider/**" so namespaced model ids resolve.');
    }
  } catch { /* a settings file this cannot read is reported by pi itself */ }
  // A settings file from before the template had them, or one written by hand,
  // leaves pi at five minutes for a silent model server and three retries. A
  // file that was not given Pion's present values gets them, once.
  try {
    const settings = join(agentDir, 'settings.json');
    const notes = refreshNotes(refreshRequestSettings(settings, join(pionDir, 'templates/agent/settings.json')));
    if (notes.length) {
      say(`NOTE: Pion's settings for a slow model server in ${settings}:`, ...notes.map(note => `      ${note}`),
        '      What these do: docs/reference.md, "Default model and curation".');
    }
  } catch { /* as above */ }

  // The global profile is the closed baseline (org endpoints only); a project
  // elevates from it through its own profile under <agentDir>/projects/, never
  // from the repository. Reconciling is monotonic: new org denials reach
  // existing installs, the user's grants are kept.
  const profilePath = join(agentDir, 'sandbox.json');
  if (materializeProfile(profilePath, 'closed').corrupt) {
    // Healing a file that does not parse is right; doing it silently is not.
    say(`NOTE: ${profilePath} did not parse and was rebuilt from the Pion`,
      '      base profile. Any domains you had added there by hand are gone: re-add them',
      '      and check the JSON is valid (a trailing comma is the usual culprit).');
  }
}

/** Start LM Studio only on its own loopback endpoint. Other local providers
 * can run alongside it, in any order in models.json.
 * @param {string} agentDir */
function startLocalModelServer(agentDir) {
  if (process.env.PION_AUTOSTART_LMS === '0' || !onPath('lms')) return;
  try {
    const provider = process.env.PION_LMS_PROVIDER || 'lmstudio';
    const endpoint = loadEndpoints(agentDir, () => {}).find(e => e.id === provider);
    if (!endpoint) return;
    const url = new URL(endpoint.baseUrl);
    if (url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') return;
    spawnSync('lms', ['server', 'start', '--port', url.port || '1234'], { stdio: 'ignore' });
  } catch { /* no usable endpoint: nothing to start */ }
}

/** A restart marker is ours when it is unowned (no pid), carries this
 * launcher's pid, or was left by a launcher that no longer runs. With two
 * pion sessions in one project, each consumes only its own restart request.
 * @param {string} marker */
function markerIsOurs(marker) {
  if (!existsSync(marker)) return false;
  let owner = '';
  try { owner = (readFileSync(marker, 'utf8').split('\n')[1] ?? '').replace(/\D/g, ''); } catch { /* unreadable: treat as unowned */ }
  if (!owner || Number(owner) === process.pid) return true;
  try { process.kill(Number(owner), 0); return false; } catch (error) {
    // EPERM: the process exists but is not ours to signal — still a live owner.
    return /** @type {NodeJS.ErrnoException} */ (error).code !== 'EPERM';
  }
}

/** Run pi and wait. Ctrl+C is pi's to handle, so the launcher ignores it.
 * @param {string[]} args @param {NodeJS.ProcessEnv} env @returns {Promise<number>} pi's exit status, the way a shell reports it */
function runPi(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { stdio: 'inherit', env });
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve(code ?? 128 + (osConstants.signals[/** @type {NodeJS.Signals} */ (signal)] ?? 0)));
  });
}

/**
 * @param {string[]} argv the user's arguments
 * @param {{pionDir: string, agentDir: string}} where
 * @returns {Promise<number>} exit status
 */
export async function main(argv, { pionDir, agentDir }) {
  try {
    return await launch(argv, pionDir, agentDir);
  } catch (error) {
    if (!(error instanceof LauncherError)) throw error;
    say(error.message);
    return 1;
  }
}

/** @param {string[]} argv @param {string} pionDir @param {string} agentDir */
async function launch(argv, pionDir, agentDir) {
  if (argv[0] === 'doctor' || argv[0] === '--doctor') {
    return spawnSync(process.execPath, [join(pionDir, 'bin/doctor.mjs'), ...argv.slice(1)], { stdio: 'inherit' }).status ?? 1;
  }
  if (argv[0] === '--version' || argv[0] === '-v') { printVersion(pionDir); return 0; }

  requireSandboxTools();
  const piCli = requirePackage(pionDir);
  // Inside pion sessions (agent bash included) the vendored tools win over PATH.
  process.env.PATH = `${join(pionDir, 'node_modules/.bin')}${delimiter}${process.env.PATH ?? ''}`;
  prepareConfigHome(pionDir, agentDir);
  startLocalModelServer(agentDir);

  // pi's "update available" check is an untracked host fetch on every launch
  // and nudges users off the pin. pi skips it for any non-empty value;
  // re-enable with an empty one: PI_SKIP_VERSION_CHECK= pion
  process.env.PI_SKIP_VERSION_CHECK ??= '1';

  if (argv.some(arg => arg === '--no-sandbox' || arg.startsWith('--no-sandbox='))) {
    throw new LauncherError('ERROR: Pion requires sandboxing.');
  }
  // pi's own switch for loading a repository's .pi files. There is none here.
  if (argv.some(arg => arg === '--approve' || arg === '-a')) {
    throw new LauncherError([
      "ERROR: --approve is not available. Pion never loads a repository's own pi files",
      '       (.pi/ settings, system prompt, skills, prompt templates; .agents/skills).',
      '       Your own skills go in ~/.agents/skills; skills for everyone go in Pion\'s skills folder.',
    ].join('\n'));
  }

  // --no-extensions makes the explicit -e list the ONLY code pi loads: a
  // repository's .pi/extensions and package entries in any settings.json are
  // never discovered. --no-mcp is a second, explicit off switch for pi's
  // built-in MCP extension, whose servers would run unsandboxed. --no-approve
  // makes pi ignore the repository's own pi files altogether (settings,
  // system prompt, skills, prompt templates) and never ask to trust them: a
  // repository cannot configure Pion or pi. Its AGENTS.md is still read, and
  // Pion itself reads .pi/policy.json, which can only tighten. A running pi
  // cannot change its -e set, so /mode writes a restart marker and exits; the
  // loop below recomputes the set and resumes the same session.
  const marker = projectStatePath(process.cwd(), 'pion-restart');
  const webExtension = join(pionDir, 'extensions/web.ts');
  const preload = `--import=${pathToFileURL(join(pionDir, 'lib/runtime.mjs')).href}`;
  process.env.PION_LAUNCHER_PID = String(process.pid);
  process.on('SIGINT', () => {});

  // A stale marker must not hijack the first exit; a live concurrent
  // launcher's pending restart is left alone.
  if (markerIsOurs(marker)) rmSync(marker, { force: true });

  let args = argv;
  /** @type {string[]} */
  let resume = [];
  let sessionsNoted = false;
  for (;;) {
    const mode = effectiveMode(process.cwd());
    // Web search loads in every mode except closed. pi does not fail on an -e
    // path that is missing, so say it instead of announcing a search that is not there.
    const search = searchEnabled(mode) && existsSync(webExtension);
    if (searchEnabled(mode) && !search && !process.env.PION_SEARCH_WARNED) {
      process.env.PION_SEARCH_WARNED = '1';
      say(`WARNING: web search is unavailable in ${mode} mode: the Pion web extension is`,
        `         missing at ${webExtension}.`,
        "         Repair it with 'sh install.sh' (or 'npm install' in a $PION_DIR checkout).");
    }
    // A repository must not decide where session transcripts go. The user's
    // own environment variable already outranks its settings file, and so
    // does pi's --session-dir flag, which also outranks this pin.
    const sessions = process.env[SESSION_DIR_ENV] ? undefined : pinnedSessionFolder(process.cwd(), agentDir);
    if (sessions && !sessionsNoted && !args.includes('--session-dir')) {
      sessionsNoted = true;
      say("NOTE: this repository's .pi/settings.json sets sessionDir. Pion ignores that:",
        `      session transcripts stay in ${sessions}`);
    }
    const code = await runPi([piCli, '--no-extensions', '-e', pionDir, ...(search ? ['-e', webExtension] : []),
      '-xt', EXCLUDED_TOOLS.join(','), '--no-mcp', '--no-approve', ...resume, ...args],
    { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} ${preload}`,
      // pi's Program Resume (1.7.0) advertises a command a capable terminal
      // may re-run to bring the session back, and it starts with the literal
      // "pi", not "pion". Re-run, pi would start without this launcher, so
      // without the lib/runtime.mjs preload: no model authorization, no
      // terminal output filter, no refusal of an @file link out of the
      // project, no block on /share and /bug, no pinned session folder, no
      // restart marker. Withholding the token turns the feature off, which is
      // what pi itself does for processes it starts. Node drops an undefined
      // value rather than passing the string.
      OSC7577_TOKEN: undefined,
      ...(sessions ? { [SESSION_DIR_ENV]: sessions } : {}) });
    if (!markerIsOurs(marker)) return code;

    // The marker's first line is the session that was live at the mode switch.
    // --session-id resumes exactly that session, or starts fresh with that id
    // if it was never saved. Not --session (errors on unknown ids) and not
    // --continue (resumes the latest SAVED session, which for an unsaved one is
    // some old conversation). An empty or malformed id falls back to
    // --continue: never a mangled id that could name the wrong session.
    let sessionId = '';
    try { sessionId = readFileSync(marker, 'utf8').split('\n')[0]; } catch { /* fall back below */ }
    rmSync(marker, { force: true });
    // Match pi's assertValidSessionId, including custom ids with dots and underscores.
    resume = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(sessionId) ? ['--session-id', sessionId] : ['--continue'];
    // Drop the user's own session selectors and initial prompt: pi rejects
    // --session-id next to --resume, and a kept prompt would be sent again.
    const keep = new Set(restartArgIndices(args));
    args = args.filter((_, index) => keep.has(index));
  }
}
