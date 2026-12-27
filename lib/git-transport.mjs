// Trusted half of git_remote. Run only the system Git in an empty private
// repository under Pion’s denied agent directory. No worktree, local paths,
// checkout config, user Git config, project hooks or model arguments cross
// this boundary. Only approved SSH operations get access to the agent socket.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { addressVerdict, resolvedAddresses } from './address.mjs';
import { agentDirectory } from './paths.mjs';
import { waitForChildProcess } from './pi-tools.mjs';

export const MAX_PACK = 64 * 1024 * 1024;
const MAX_REVIEW = 128 * 1024;
const failed = 'Git transfer failed. Check your SSH key, known hosts and access, then fetch before retrying.';

/** Resolve only after approval. Pin the public address while verifying the
 * key against the approved host. No second lookup or local SSH config.
 * @param {string} host @param {string[]} denied */
export async function checkedSSH(host, denied) {
  if (host !== 'github.com' && host !== 'gitlab.com') throw new Error('Unsupported SSH host.');
  const addresses = await resolvedAddresses(host);
  const ip = addresses[0];
  if (addressVerdict(addresses, denied) !== 'public')
    throw new Error('Git destination refused by network policy.');
  return '/usr/bin/ssh -F /dev/null -oBatchMode=yes -oStrictHostKeyChecking=yes -oUpdateHostKeys=no ' +
    '-oClearAllForwardings=yes -oForwardAgent=no -oPermitLocalCommand=no -oPreferredAuthentications=publickey ' +
    `-oConnectTimeout=10 -oHostKeyAlias=${host} -oHostName=${ip}`;
}

/** @param {string} dir @param {string[]} args @param {AbortSignal} signal
 * @param {{input?:Buffer|import('node:stream').Readable, stdout?:import('node:stream').Writable, ssh?:string, fileLimit?:number}} [options] */
async function git(dir, args, signal, { input, stdout, ssh, fileLimit } = {}) {
  signal.throwIfAborted();
  // Git fetch invokes index-pack internally without --max-input-size.
  // Limit each output file before that process can write its first byte.
  // Bash (non-POSIX) counts KiB. No interpolated script, startup files or
  // inherited shell environment. Git arguments remain separate argv entries.
  const limit = ['--noprofile', '--norc', '-c',
    'ulimit -c 0 && ulimit -f "$1" && shift && exec /usr/bin/git "$@"', 'pion-git', String(Math.floor((fileLimit ?? 0) / 1024))];
  const child = spawn(fileLimit ? '/bin/bash' : '/usr/bin/git', [...(fileLimit ? limit : []),
    '-c', 'core.hooksPath=/dev/null', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false',
    '-c', 'transfer.fsckObjects=true', '-c', 'pack.threads=1', '-c', 'pack.windowMemory=16m',
    '-c', 'core.deltaBaseCacheLimit=16m', ...args], {
    cwd: dir, detached: true, stdio: ['pipe', 'pipe', 'ignore'],
    env: {
      PATH: '/usr/bin:/bin', HOME: dir, GIT_DIR: dir, LC_ALL: 'C', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
      GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ATTR_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
      GIT_ALLOW_PROTOCOL: ssh ? 'ssh' : '', GIT_SSH_VARIANT: 'ssh',
      ...(ssh && { GIT_SSH_COMMAND: ssh, SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK }),
    },
  });
  const kill = () => {
    if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }
  };
  const stop = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
  stop.addEventListener('abort', kill, { once: true });
  if (stop.aborted) kill();
  /** @type {Buffer[]} */
  const chunks = [];
  let size = 0;
  try {
    if (stdout) child.stdout.pipe(stdout, { end: false });
    else child.stdout.on('data', data => { size += data.length; if (size > MAX_REVIEW) kill(); else chunks.push(data); });
    child.stdin.on('error', () => {});
    if (input && !Buffer.isBuffer(input)) input.pipe(child.stdin);
    else child.stdin.end(input);
    const code = await waitForChildProcess(child);
    stop.throwIfAborted();
    if (size > MAX_REVIEW) throw new Error('Git transfer or review is too large. Use your terminal.');
    if (code !== 0) {
      if (ssh && fileLimit) throw new Error(failed + ' Check that the complete history fits the 64 MiB limit.');
      throw new Error(ssh ? failed : 'Cannot verify this Git history. Use your terminal.');
    }
    return Buffer.concat(chunks);
  } finally { stop.removeEventListener('abort', kill); }
}

/**
 * @typedef {(output: import('node:stream').Writable, signal: AbortSignal) => Promise<unknown>} PackWriter
 * @typedef {(input: import('node:stream').Readable, signal: AbortSignal) => Promise<unknown>} PackReader
 */

/** Pipe two processes with bounded buffering. EOF follows successful
 * production only. Either side failing must stop and reap the other before
 * the private repository is removed.
 * @param {PackWriter} produce @param {PackReader} consume @param {AbortSignal} signal @param {number} [limit] */
export async function pipePack(produce, consume, signal, limit = MAX_PACK) {
  signal.throwIfAborted();
  const stop = new AbortController();
  const combined = AbortSignal.any([signal, stop.signal]);
  let size = 0;
  // index-pack can exit on the trailer before the writer reports success.
  // Hold just the final chunk until pack.end() so a valid early exit cannot
  // race the EOF check. A failed producer never releases the trailer.
  /** @type {Buffer | undefined} */
  let tail;
  const pack = new Transform({
    transform(chunk, _encoding, done) {
      if (!chunk.length) return done();
      size += chunk.length;
      if (size > limit) {
        stop.abort(new Error('Git transfer exceeds the size limit. Use your terminal.'));
        return done();
      }
      const previous = tail;
      tail = chunk;
      done(null, previous);
    },
    flush(done) { done(null, tail); },
  });
  const cancel = () => pack.destroy();
  combined.addEventListener('abort', cancel, { once: true });
  const writer = async () => { await produce(pack, combined); combined.throwIfAborted(); pack.end(); };
  const reader = async () => {
    await consume(pack, combined);
    if (!pack.readableEnded) throw new Error('Git stopped reading an incomplete pack.');
  };
  const tasks = [reader(), writer()];
  try {
    await Promise.all(tasks);
    combined.throwIfAborted();
  } catch (error) {
    stop.abort(error);
    await Promise.allSettled(tasks);
    throw combined.reason;
  } finally {
    combined.removeEventListener('abort', cancel);
    pack.destroy();
  }
}

/** A push is prepared and checked before any network access. The lease is
 * an exact old-tip check, never permission to discard history. The old tip
 * must be an ancestor in this clean repository. Empty means create only.
 * @param {import('./git-remote.mjs').Target} target @param {AbortSignal} signal @param {number} [limit] */
export async function transfer(target, signal, limit = MAX_PACK) {
  if (!Number.isSafeInteger(limit) || limit < 1024 || limit > MAX_PACK || limit % 1024) throw new Error('Invalid pack limit.');
  const { host, path, branch, head, old } = target;
  const url = `git@${host}:${path}.git`, ref = 'refs/heads/' + branch;
  const dir = mkdtempSync(join(agentDirectory(), 'transfer-'));
  const close = () => rmSync(dir, { recursive: true, force: true });
  try { await git(dir, ['init', '--bare', '--template=', '--quiet', '.'], signal); }
  catch (error) { close(); throw error; }
  /** @type {Set<string>} */
  const outgoing = new Set();
  const diffOptions = ['--no-ext-diff', '--no-textconv', '--no-color', '--no-renames'];
  return {
    close,
    /** @param {PackWriter} produce */
    async prepare(produce) {
      await pipePack(produce, (input, stop) => git(dir,
        ['index-pack', '--stdin', '--strict', '--threads=1', '--max-input-size=' + limit], stop, { input, fileLimit: limit }), signal, limit);
      await git(dir, ['cat-file', '-e', head + '^{commit}'], signal);
      if (old) {
        try { await git(dir, ['merge-base', '--is-ancestor', old, head], signal); }
        catch { throw new Error('The tracking tip is not an ancestor of HEAD. Fetch and reconcile your branch first.'); }
      }
      const log = await git(dir, ['log', '--no-decorate', '--format=%H %s', head, ...(old ? ['^' + old] : []), '--'], signal);
      const commits = log.toString('utf8').trimEnd().split('\n');
      for (const line of commits) {
        if (!/^[0-9a-f]{40}( |$)/.test(line)) throw new Error('Cannot read the outgoing history.');
        outgoing.add(line.slice(0, 40));
      }
      return commits;
    },
    /** @param {string} id @param {boolean} [patch] */
    async commit(id, patch = false) {
      if (!outgoing.has(id)) throw new Error('Not an outgoing commit.');
      // Show each parent of a merge, and additions in the initial commit.
      return (await git(dir, ['diff-tree', '--root', '-m', '-r', '--no-commit-id', ...diffOptions,
        patch ? '-p' : '--name-status', id, '--'], signal)).toString('utf8');
    },
    async diff() {
      const base = old || '4b825dc642cb6eb9a060e54bf8d69288fbee4904'; // Git’s empty SHA-1 tree
      return (await git(dir, ['diff', ...diffOptions, base, head, '--'], signal)).toString('utf8');
    },
    /** @param {string} ssh */
    async push(ssh) {
      if (!outgoing.has(head) || !ssh) throw new Error('Git history was not verified.');
      const result = await git(dir, ['push', '--porcelain', '--no-verify', '--no-follow-tags', '--recurse-submodules=no',
        `--force-with-lease=${ref}:${old}`, url, `${head}:${ref}`], signal, { ssh });
      // An already-up-to-date response can bypass Git’s lease check.
      if (!result.toString().includes(`\n${old ? ' ' : '*'}\t${head}:${ref}\t`))
        throw new Error('Unexpected remote response. Fetch to verify the branch before retrying.');
    },
    /** @param {string} ssh */
    async fetch(ssh) {
      if (!ssh) throw new Error('Git transport unavailable.');
      // Keep even the smallest receive in a pack. Unpacking to loose
      // objects would turn a per-file bound into an unbounded total.
      await git(dir, ['-c', 'fetch.unpackLimit=1', 'fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head',
        url, ref + ':refs/heads/transfer'], signal, { ssh, fileLimit: limit });
      const tip = (await git(dir, ['rev-parse', '--verify', 'refs/heads/transfer^{commit}'], signal)).toString().trim();
      if (!/^[0-9a-f]{40}$/.test(tip)) throw new Error('Unsupported remote tip.');
      // Only the verified tip's reachable history crosses into the project.
      return { tip,
        /** @param {PackReader} consume */
        install: consume => pipePack((stdout, stop) => git(dir, ['pack-objects', '--stdout', '--revs'],
          stop, { input: Buffer.from(tip + '\n'), stdout }), consume, signal, limit),
      };
    },
  };
}
