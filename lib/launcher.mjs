// The Pion launcher: everything between typing `pion` and pi running, in one
// process. bin/pion is a shell shim that checks Node and hands over to main().
//
// Plain `pi` stays vanilla (~/.pi/agent); `pion` uses its own ~/.pion/agent, so
// what you installed into your personal pi never reaches the sandboxed
// harness, and Pion never touches your pi config.
import { spawn, spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, realpathSync } from 'node:fs';
import { createConnection } from 'node:net';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { constants as osConstants } from 'node:os';
import { pathToFileURL } from 'node:url';
import { prepareConfigHome } from './config-home.mjs';
import { loadEndpoints } from './endpoints.mjs';
import { sessionLaunch } from './session-options.mjs';
import { PI_CLI, PI_PACKAGE } from './extension-check.mjs';
import { freshChat, previewInput } from './startup-input.mjs';
import { helpFor } from './help.mjs';
import { configuredModel } from './provider-models.mjs';
import { launchOptions, restartArgs, startupPath } from './restart-args.mjs';
import { SESSION_DIR_ENV, matchesSession, pinnedSessionFolder } from './session-folder.mjs';
import { InvalidPolicyError, readJson, readPolicy } from './settings.mjs';
import { present } from './paths.mjs';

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
  console.log(`Pion ${version(pionDir)} (Pi ${version(join(pionDir, PI_PACKAGE))})`);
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
 * the .bin/pi shim. The upstream bundle uses another ModelRuntime.
 * runtime.mjs requires the modular path even on a trimmed installation.
 * @param {string} pionDir */
function requirePackage(pionDir) {
  if (!existsSync(join(pionDir, 'org-config.json'))) {
    throw new LauncherError(`ERROR: Pion package not found at ${pionDir}. Re-run 'sh install.sh' from a Pion checkout.`);
  }
  const piCli = join(pionDir, PI_CLI);
  if (!existsSync(piCli) || !existsSync(join(pionDir, 'node_modules/@anthropic-ai/sandbox-runtime'))) {
    throw new LauncherError([
      `ERROR: ${pionDir} is missing its vendored dependencies.`,
      "       Installed runtime: re-run 'sh install.sh' from a Pion checkout.",
      "       Dev checkout ($PION_DIR): run 'npm install' in it first.",
    ].join('\n'));
  }
  return piCli;
}

/** A listener already owns the port. Don't launch a competing server or
 * send a second model-list request. @param {string} host @param {number} port
 * @param {number} timeout @returns {Promise<boolean>} */
function listening(host, port, timeout) {
  return new Promise(resolve => {
    const socket = createConnection({ host, port });
    const finish = (/** @type {boolean} */ open) => { socket.destroy(); resolve(open); };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.setTimeout(timeout, () => finish(false));
  });
}

/** Start LM Studio only on its own loopback endpoint. Other local providers
 * can run alongside it, in any order in models.json.
 * @param {string} agentDir @param {string} [onlyProvider] @param {number} [deadline] */
async function startLocalModelServer(agentDir, onlyProvider, deadline) {
  if (process.env.PION_AUTOSTART_LMS === '0' || !onPath('lms')) return;
  try {
    const provider = process.env.PION_LMS_PROVIDER || 'lmstudio';
    if (onlyProvider && onlyProvider !== provider) return;
    const endpoint = loadEndpoints(agentDir, () => {}).find(e => e.id === provider);
    if (!endpoint) return;
    const url = new URL(endpoint.baseUrl);
    if (url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') return;
    const port = Number(url.port || '1234');
    const until = Math.min(deadline ?? Infinity, Date.now() + 3000);
    const hosts = url.hostname === 'localhost' ? ['127.0.0.1', '::1'] : [url.hostname];
    const timeout = Math.min(200, until - Date.now());
    if (timeout <= 0 || (await Promise.all(hosts.map(host => listening(host, port, timeout)))).some(Boolean)) return;
    const remaining = until - Date.now();
    if (remaining > 0) spawnSync('lms', ['server', 'start', '--port', String(port)], {
      stdio: 'ignore', timeout: remaining, killSignal: 'SIGKILL',
    });
  } catch { /* no usable endpoint: nothing to start */ }
}

/** Restrict both discovery and request authorization, without changing the
 * user's saved model or approvals. List mode needs no default model.
 * @param {string} agentDir @param {ReturnType<typeof launchOptions>} options */
function pinnedModel(agentDir, { onlyProvider, model, listModels }) {
  if (!onlyProvider) return;
  if (!loadEndpoints(agentDir, () => {}).some(e => e.id === onlyProvider)) {
    throw new LauncherError('ERROR: --only-provider must name a configured provider in models.json. Check pion doctor.');
  }
  if (listModels) return;
  if (model) {
    const prefix = onlyProvider + '/';
    const id = model.startsWith(prefix) ? model.slice(prefix.length) : model;
    if (!id) throw new LauncherError('ERROR: --only-provider requires an exact model ID.');
    return id;
  }
  const saved = configuredModel(readJson(join(agentDir, 'settings.json'), null));
  if (saved?.provider === onlyProvider && saved.id.trim()) return saved.id;
  throw new LauncherError('ERROR: No saved default for this provider. Add --model <exact-id> or use --list-models.');
}

/** @typedef {{cwd: string, sessionId: string, sessionFile?: string, pending?: boolean, pendingName?: string,
 *   fresh?: boolean, sensitive?: '1'|'strict', strictSecrets?: boolean}} Restart */
/** @typedef {{remaining?: number, deadline?: number}} RunLimits */

/** A private IPC channel ties a restart to the exact child that requested it.
 * Wait for close so the last message is delivered even on immediate shutdown.
 * @param {string[]} args @param {NodeJS.ProcessEnv} env @param {string} cwd
 * @param {RunLimits} limits Shared across /mode restarts.
 * @returns {Promise<{code:number, restart?:Restart}>} */
function runPi(args, env, cwd, limits) {
  return new Promise((resolve, reject) => {
    env.PION_REQUESTS_LEFT = limits.remaining?.toString();
    env.PION_DEADLINE_MS = limits.deadline?.toString();
    if (env.PI_TIMING === '1') say(`Pion launcher ${Math.round(performance.now())} ms`);
    const child = spawn(process.execPath, args, { stdio: ['inherit', 'inherit', 'inherit', 'ipc'], env, cwd });
    /** @type {number | undefined} */
    let exitCode;
    /** @type {NodeJS.Timeout | undefined} */
    let force;
    const stop = (/** @type {string | number} */ reason) => {
      if (exitCode !== undefined) return;
      exitCode = typeof reason === 'number' ? reason : 124;
      if (typeof reason === 'string') say(`Pion: ${reason} reached. Stopping this run. Partial changes may remain.`);
      // Let Pi dispose the session and sandbox. Also bound a stuck shutdown.
      child.kill('SIGTERM');
      force = setTimeout(() => child.kill('SIGKILL'), 2000);
      force.unref();
    };
    if (env.PION_STARTUP_INPUT) previewInput(child, stop);
    const timer = limits.deadline === undefined ? undefined :
      setTimeout(() => stop('--max-duration'), Math.max(0, limits.deadline - Date.now()));
    /** @type {Restart | undefined} */
    let restart;
    child.on('message', message => {
      if (!message || typeof message !== 'object' || !('type' in message)) return;
      if (message.type === 'pion:request' && limits.remaining !== undefined) {
        if (limits.remaining === 0) stop('--max-requests');
        else limits.remaining--;
      } else if (message.type === 'pion:restart') {
        restart = /** @type {Restart & {type: string}} */ (message);
      }
    });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (limits.deadline !== undefined && Date.now() >= limits.deadline) stop('--max-duration');
      clearTimeout(force);
      resolve({ code: exitCode ?? code ?? 128 + (osConstants.signals[/** @type {NodeJS.Signals} */ (signal)] ?? 0), restart });
    });
  });
}

/**
 * @param {string[]} argv the user's arguments
 * @param {{pionDir: string, agentDir: string}} where
 * @returns {Promise<number>} exit status
 */
export async function main(argv, { pionDir, agentDir }) {
  try {
    return await launch(argv, resolve(pionDir), resolve(agentDir));
  } catch (error) {
    if (error instanceof InvalidPolicyError) say(error.startupMessage);
    else if (error instanceof LauncherError) say(error.message);
    else throw error;
    return 1;
  }
}

/** @param {string[]} argv @param {string} pionDir @param {string} agentDir */
async function launch(argv, pionDir, agentDir) {
  const help = helpFor(argv);
  if (help) { console.log(help); return 0; }
  if (argv[0] === 'doctor' || argv[0] === '--doctor') {
    return spawnSync(process.execPath, [join(pionDir, 'bin/doctor.mjs'), ...argv.slice(1)], { stdio: 'inherit' }).status ?? 1;
  }
  if (argv[0] === 'setup') {
    requirePackage(pionDir);
    prepareConfigHome(agentDir, join(pionDir, 'templates/agent'), say);
    return spawnSync(process.execPath, [join(pionDir, 'bin/setup.mjs'), ...argv.slice(1)], { stdio: 'inherit' }).status ?? 1;
  }
  if (argv[0] === '--version' || argv[0] === '-v') { printVersion(pionDir); return 0; }

  let options;
  try { options = launchOptions(argv); }
  catch (error) { throw new LauncherError(`ERROR: ${error instanceof Error ? error.message : error}`); }
  const { onlyProvider } = options;
  const limits = { remaining: options.maxRequests, deadline: options.durationMs && Date.now() + options.durationMs };
  argv = options.args;
  requireSandboxTools();
  const piCli = requirePackage(pionDir);
  // Stop before settings migrations or server startup. Recheck after
  // startup and on each restart in case the policy or project changed.
  const originalCwd = process.cwd();
  readPolicy(originalCwd);

  // Inside pion sessions (agent bash included) the vendored tools win over PATH.
  process.env.PATH = `${join(pionDir, 'node_modules/.bin')}${delimiter}${process.env.PATH ?? ''}`;
  prepareConfigHome(agentDir, join(pionDir, 'templates/agent'), say);
  const onlyModel = pinnedModel(agentDir, options);
  await startLocalModelServer(agentDir, onlyProvider, limits.deadline);

  // pi's "update available" check is an untracked host fetch on every launch
  // and nudges users off the pin. pi skips it for any non-empty value;
  // re-enable with an empty one: PI_SKIP_VERSION_CHECK= pion
  process.env.PI_SKIP_VERSION_CHECK ??= '1';

  // --no-extensions makes the explicit -e list the ONLY code pi loads: a
  // repository's .pi/extensions and package entries in any settings.json are
  // never discovered. --no-mcp is a second, explicit off switch for pi's
  // built-in MCP extension, whose servers would run unsandboxed. --no-approve
  // makes pi ignore the repository's own pi files altogether (settings,
  // system prompt, skills, prompt templates) and never ask to trust them: a
  // repository cannot configure Pion or pi. Its AGENTS.md is still read, and
  // Pion itself reads .pi/policy.json, which can only tighten. A /mode
  // restart rebuilds the sandbox and resumes the chat in its active project.
  let cwd = originalCwd;
  // pi can silently skip a missing optional extension. A later /resume can
  // need web tools even if the project we start in is closed.
  if (!existsSync(join(pionDir, 'extensions/web.ts'))) {
    say("WARNING: web search is unavailable: Pion's web extension is missing.",
      "         Repair it with 'sh install.sh' or restore the checkout.");
  }
  // Match runtime.mjs's import.meta.url even in a linked installation.
  // It removes this exact flag before the sandbox scan starts a worker.
  const preload = `--import=${pathToFileURL(realpathSync(join(pionDir, 'lib/runtime.mjs'))).href}`;
  process.on('SIGINT', () => {});

  const session = sessionLaunch({ ...options, onlyModel }, options.exclusions);
  // Only a new interactive chat, never a picker, /mode restart or initial
  // message. Pi still owns all submission, history and command handling.
  let preview = process.stdin.isTTY && process.stdout.isTTY && !process.stdin.isRaw &&
    typeof process.stdin.setRawMode === 'function' && process.env.TERM !== 'dumb' &&
    freshChat(argv);
  let args = [...session.args, ...argv];
  /** @type {string[]} */
  let resume = [];
  let pendingName, pendingSensitive;
  let sessionsNoted = false;
  for (;;) {
    readPolicy(cwd); // Reject malformed policy before handing control to pi.
    // A repository must not decide where session transcripts go. The user's
    // own environment variable already outranks its settings file, and so
    // does pi's --session-dir flag, which also outranks this pin.
    const configured = process.env[SESSION_DIR_ENV];
    const sessions = configured ? undefined : pinnedSessionFolder(cwd, agentDir);
    if (sessions && !sessionsNoted && !args.includes('--session-dir')) {
      sessionsNoted = true;
      say("NOTE: this repository's .pi/settings.json sets sessionDir. Pion ignores that:",
        `      session transcripts stay in ${sessions}`);
    }
    const { code, restart } = await runPi([piCli, '--no-extensions', '-e', pionDir,
      '-xt', session.exclude, '--no-mcp', '--no-approve', ...resume, ...args],
    { ...process.env, PWD: cwd, PI_CODING_AGENT_DIR: agentDir, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} ${preload}`,
      ...session.env,
      PION_STARTUP_INPUT: preview ? '1' : undefined,
      // Explicit /mode choices supersede launch presets. A resume in some
      // other project must never import Daily from the launch directory.
      PION_DAILY_PROJECT: options.preset === 'daily' ? originalCwd : undefined,
      PION_DAILY_GIT_OFF: undefined,
      PION_SENSITIVE: options.preset === 'sensitive' ? '1' : undefined,
      PION_SENSITIVE_SESSION: pendingSensitive,
      PION_PENDING_NAME: pendingName,
      // pi's Program Resume (1.7.0) advertises a command a capable terminal
      // may re-run to bring the session back, and it starts with the literal
      // "pi", not "pion". Re-run, pi would start without this launcher, so
      // without the lib/runtime.mjs preload: no model authorization, no
      // terminal output filter, no refusal of an @file link out of the
      // project, no block on /share and /bug, no pinned session folder, no
      // restart channel. Withholding the token turns the feature off, which is
      // what pi itself does for processes it starts. Node drops an undefined
      // value rather than passing the string.
      OSC7577_TOKEN: undefined,
      [SESSION_DIR_ENV]: configured ? startupPath(configured, originalCwd) : sessions }, cwd, limits);
    preview = false;
    if (!restart || code !== 0) return code;

    // A saved transcript may be outside the default session directory.
    // Only an explicitly pending destination should still be absent.
    // Recheck identity after the child exits, even if the path still exists.
    const { sessionFile, sessionId } = restart;
    const pending = restart.pending === true;
    if (typeof restart.cwd !== 'string' || !isAbsolute(restart.cwd) ||
        typeof sessionId !== 'string' || !/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(sessionId) ||
        (pending && (!sessionFile || restart.fresh)) ||
        (restart.sensitive !== undefined && restart.sensitive !== '1' && restart.sensitive !== 'strict') ||
        (sessionFile !== undefined && (typeof sessionFile !== 'string' || !isAbsolute(sessionFile) ||
          (pending ? present(sessionFile) : !matchesSession(sessionFile, sessionId, restart.sensitive ?? false))))) {
      throw new LauncherError('Pion could not resume this session. Use pion --resume to choose a chat.');
    }
    cwd = restart.cwd;
    options.preset = undefined;
    pendingSensitive = restart.sensitive;
    // The strict preset can add the launch restriction, never remove it.
    if (restart.strictSecrets === true) session.env.PION_STRICT_SECRETS = '1';
    resume = restart.fresh === true ? [] : sessionFile ? ['--session', sessionFile] : ['--session-id', sessionId];
    pendingName = !restart.fresh && (!sessionFile || pending) ? restart.pendingName : undefined;
    // Drop the user's own session selectors and initial prompt: pi rejects
    // --session-id next to --resume, and a kept prompt would be sent again.
    args = restartArgs(args, cwd === originalCwd ? undefined : originalCwd);
  }
}
