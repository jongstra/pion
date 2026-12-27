// Trusted half of git_remote. Run only the system Git in an empty private
// repository under Pion’s denied agent directory. No worktree, local paths,
// checkout config, user Git config, project hooks or model arguments cross
// this boundary. Only approved SSH operations get access to the agent socket.
import { spawn } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { addressClass } from './address.mjs';
import { agentDirectory } from './paths.mjs';
import { waitForChildProcess } from './pi-tools.mjs';
import { domainMatches } from './web.mjs';

export const MAX_PACK = 64 * 1024 * 1024;
const MAX_REVIEW = 128 * 1024;
const failed = 'Git transfer failed. Check your SSH key, known hosts and access, then fetch before retrying.';

/** Resolve only after approval. Pin the public address while verifying the
 * key against the approved host. No second lookup or local SSH config.
 * @param {string} host @param {string[]} denied */
export async function checkedSSH(host, denied) {
  if (host !== 'github.com' && host !== 'gitlab.com') throw new Error('Unsupported SSH host.');
  const addresses = await lookup(host, { all: true });
  const ip = addresses[0]?.address;
  if (!ip || addresses.some(({ address }) => !/^[0-9a-f:.]+$/i.test(address) ||
      addressClass(address) !== 'public' || denied.some(rule => domainMatches(address, rule))))
    throw new Error('Git destination refused by network policy.');
  return '/usr/bin/ssh -F /dev/null -oBatchMode=yes -oStrictHostKeyChecking=yes -oUpdateHostKeys=no ' +
    '-oClearAllForwardings=yes -oForwardAgent=no -oPermitLocalCommand=no -oPreferredAuthentications=publickey ' +
    `-oConnectTimeout=10 -oHostKeyAlias=${host} -oHostName=${ip}`;
}

/** @param {string} dir @param {string[]} args @param {AbortSignal} signal
 * @param {{input?:Buffer, ssh?:string, limit?:number}} [options] */
async function git(dir, args, signal, { input, ssh, limit = MAX_REVIEW } = {}) {
  signal.throwIfAborted();
  const child = spawn('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', '-c', 'gc.auto=0',
    '-c', 'maintenance.auto=false', '-c', 'transfer.fsckObjects=true', '-c', 'pack.threads=1', ...args], {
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
  /** @type {Buffer[]} */
  const chunks = [];
  let size = 0;
  try {
    child.stdout.on('data', data => { size += data.length; if (size > limit) kill(); else chunks.push(data); });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    const code = await waitForChildProcess(child);
    stop.throwIfAborted();
    if (size > limit) throw new Error('Git transfer or review is too large. Use your terminal.');
    if (code !== 0) throw new Error(ssh ? failed : 'Cannot verify this Git history. Use your terminal.');
    return Buffer.concat(chunks);
  } finally { stop.removeEventListener('abort', kill); }
}

/** A push is prepared and checked before any network access. The lease is
 * an exact old-tip check, never permission to discard history. The old tip
 * must be an ancestor in this clean repository. Empty means create only.
 * @param {import('./git-remote.mjs').Target} target @param {AbortSignal} signal */
export async function transfer(target, signal) {
  const { host, path, branch, head, old } = target;
  const url = `git@${host}:${path}.git`, ref = 'refs/heads/' + branch;
  const dir = mkdtempSync(join(agentDirectory(), 'transfer-'));
  const close = () => rmSync(dir, { recursive: true, force: true });
  try { await git(dir, ['init', '--bare', '--template=', '--quiet', '.'], signal); }
  catch (error) { close(); throw error; }
  let verified = false;
  return {
    close,
    /** @param {Buffer} input */
    async prepare(input) {
      await git(dir, ['index-pack', '--stdin', '--strict', '--threads=1'], signal, { input });
      await git(dir, ['cat-file', '-e', head + '^{commit}'], signal);
      if (old) {
        try { await git(dir, ['merge-base', '--is-ancestor', old, head], signal); }
        catch { throw new Error('The tracking tip is not an ancestor of HEAD. Fetch and reconcile your branch first.'); }
      }
      const log = await git(dir, ['log', '--no-decorate', '--format=%H %s', head, ...(old ? ['^' + old] : []), '--'], signal);
      verified = true;
      return log.toString('utf8').trimEnd().split('\n');
    },
    async diff() {
      const base = old || '4b825dc642cb6eb9a060e54bf8d69288fbee4904'; // Git’s empty SHA-1 tree
      return (await git(dir, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', base, head, '--'], signal)).toString('utf8');
    },
    /** @param {string} ssh */
    async push(ssh) {
      if (!verified || !ssh) throw new Error('Git history was not verified.');
      const result = await git(dir, ['push', '--porcelain', '--no-verify', '--no-follow-tags', '--recurse-submodules=no',
        `--force-with-lease=${ref}:${old}`, url, `${head}:${ref}`], signal, { ssh });
      // An already-up-to-date response can bypass Git’s lease check.
      if (!result.toString().includes(`\n${old ? ' ' : '*'}\t${head}:${ref}\t`))
        throw new Error('Unexpected remote response. Fetch to verify the branch before retrying.');
    },
    /** @param {string} ssh */
    async fetch(ssh) {
      if (!ssh) throw new Error('Git transport unavailable.');
      await git(dir, ['fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head',
        url, ref + ':refs/heads/transfer'], signal, { ssh });
      const tip = (await git(dir, ['rev-parse', '--verify', 'refs/heads/transfer^{commit}'], signal)).toString().trim();
      if (!/^[0-9a-f]{40}$/.test(tip)) throw new Error('Unsupported remote tip.');
      const pack = await git(dir, ['pack-objects', '--stdout', '--revs'], signal, { input: Buffer.from(tip + '\n'), limit: MAX_PACK });
      return { tip, pack };
    },
  };
}
