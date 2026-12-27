import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { commandTempFolder, sandboxManager, sandboxState, requireSandbox } from './sandbox-state.mjs';
import { waitForChildProcess } from './pi-tools.mjs';

// No credentials or interpreter startup hooks cross the host/agent boundary.
const ENVIRONMENT = ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'LC_CTYPE',
  'TERM', 'COLORTERM', 'TZ', 'USER', 'LOGNAME', 'JAVA_HOME', 'CARGO_HOME', 'RUSTUP_HOME',
  'VIRTUAL_ENV', 'CONDA_PREFIX', 'SDKROOT', 'DEVELOPER_DIR', 'SSL_CERT_FILE', 'SSL_CERT_DIR'];
/** @param {NodeJS.ProcessEnv} [source] */
export function agentEnvironment(source = process.env) {
  const env = Object.fromEntries(ENVIRONMENT.filter(k => source[k] !== undefined).map(k => [k, source[k]]));
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major >= 24 || major === 22 && minor >= 21) env.NODE_USE_ENV_PROXY = '1';
  Object.assign(env, gitGlobalConfig(env.HOME));
  // The Hugging Face library stops with an error when its token file exists
  // but cannot be read, and Pion denies that file. An empty one means "not
  // logged in": public downloads work, the user's login stays out of reach.
  env.HF_TOKEN_PATH = '/dev/null';
  return env;
}

/** Pion write-protects ~/.gitconfig and ~/.config/git/config. When one does not
 * exist and the home folder is writable in the sandbox, Linux puts an
 * unreadable placeholder there, and git treats an unreadable global config as
 * fatal. Point git at exactly the files it would read anyway, so it never
 * opens a placeholder. Both present (or no HOME): git's default is right.
 * @param {string | undefined} home */
export function gitGlobalConfig(home) {
  if (!home) return {};
  const present = [join(home, '.config', 'git', 'config'), join(home, '.gitconfig')].filter(path => existsSync(path));
  if (present.length === 2) return {};
  return { GIT_CONFIG_GLOBAL: present[0] ?? '/dev/null' };
}
/** Quote one literal shell argument. @param {string} value */
export const shellQuote = value => "'" + value.replace(/'/g, "'\\''") + "'";

export class SandboxTimeoutError extends Error {
  /** @param {number} seconds */
  constructor(seconds) {
    super(`Command timed out after ${seconds}s`);
    this.seconds = seconds;
  }
}

/** @typedef {Parameters<import('@earendil-works/pi-coding-agent').BashOperations['exec']>[2]} BashOptions */
/** The only agent subprocess entry point. Never honor project shellPath or inherited hooks.
 * A stream receives stdout with backpressure. Its owner closes it after the
 * command settles, including when startup fails or inherited pipes time out.
 * @param {string} command @param {string} cwd
 * @param {Omit<BashOptions, 'onData'> & { input?: Buffer | import('node:stream').Readable } & (
 *   { onData: BashOptions['onData'], onStderr?: BashOptions['onData'] } |
 *   { stdout: import('node:stream').Writable, onStderr: BashOptions['onData'] }
 * )} options */
export async function runSandboxed(command, cwd, options) {
  // Also covers ! commands and subprocesses run outside the ordinary tool hook.
  const refresh = sandboxState.checkNetwork?.();
  if (refresh) await refresh;
  const generation = sandboxState.edits;
  return execute(command, cwd, options, () => {
    requireSandbox();
    if (generation !== sandboxState.edits) throw new Error('Sandbox permissions changed. Retry the command.');
  });
}

/** A fixed, harmless startup check; it cannot execute agent-supplied commands.
 * Uses the same wrapper, environment, timeout and cleanup as every tool.
 * @param {string} cwd */
export async function probeSandbox(cwd) {
  let output = '';
  const { exitCode } = await execute('true', cwd, {
    signal: AbortSignal.timeout(10_000), timeout: 10,
    onData: chunk => { output = (output + chunk.toString()).slice(0, 2000); },
  }, () => {});
  if (exitCode !== 0) throw new Error(`Sandbox startup check exited ${exitCode}: ${output.trim() || 'no diagnostic output'}`);
}

/** @param {string} command @param {string} cwd
 * @param {Parameters<typeof runSandboxed>[2]} options @param {() => void} checkReady */
async function execute(command, cwd, options, checkReady) {
  const { timeout, env, input } = options;
  const run = sandboxState.runSignal;
  const signal = run && options.signal ? AbortSignal.any([run, options.signal]) : run ?? options.signal;
  checkReady();
  signal?.throwIfAborted();
  if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0 || timeout > 2147483)) throw new Error('Invalid command timeout');
  // The wrapper names this folder as the command's TMPDIR: make sure it is there.
  commandTempFolder();
  const { argv } = await sandboxManager.wrapWithSandboxArgv(command, '/bin/bash', undefined, signal, cwd);
  // A successful wrap owns one runtime cleanup count, even if spawn fails.
  // A failed wrap unwinds its own count; cleaning it twice could expose paths
  // still protected by another running command.
  let timer;
  let kill = () => {};
  try {
    checkReady();
    signal?.throwIfAborted();
    const child = spawn(argv[0], argv.slice(1), { cwd, env: agentEnvironment(env), shell: false,
      detached: true, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    kill = () => { if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } } };
    let timedOut = false;
    timer = timeout === undefined ? undefined : setTimeout(() => { timedOut = true; kill(); }, timeout * 1000);
    signal?.addEventListener('abort', kill, { once: true });
    if (signal?.aborted) kill();
    if ('stdout' in options) {
      child.stdout?.pipe(options.stdout, { end: false });
      child.stderr?.on('data', options.onStderr);
    } else {
      child.stdout?.on('data', options.onData);
      child.stderr?.on('data', options.onStderr ?? options.onData);
    }
    // A command that stops reading early fails by its own exit code.
    child.stdin?.on('error', () => {});
    if (child.stdin) {
      if (Buffer.isBuffer(input)) child.stdin.end(input);
      else input?.pipe(child.stdin);
    }
    const exitCode = await waitForChildProcess(child);
    signal?.throwIfAborted();
    if (timedOut && timeout !== undefined) throw new SandboxTimeoutError(timeout);
    return { exitCode };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', kill);
    sandboxManager.cleanupAfterCommand();
  }
}
