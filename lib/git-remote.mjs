// Repository operations always run inside Pion’s command sandbox. The only
// transfer into the private transport is a bounded Git pack and a validated
// target. Never return repository config or raw Git diagnostics to the agent.
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { audit } from './audit.mjs';
import { checkedSSH, MAX_PACK, transfer } from './git-transport.mjs';
import { effectivePolicy } from './policy.mjs';
import { runSandboxed, shellQuote } from './sandbox-exec.mjs';
import { allowedDomains } from './sandbox-policy.mjs';
import { requireSandbox, sandboxState } from './sandbox-state.mjs';
import { domainMatches } from './web.mjs';

/** @typedef {{ host: string, path: string, url: string, branch: string, head: string, old: string, repo: string }} Target
 * @typedef {{ cwd: string, session: () => string | undefined }} Access
 * @typedef {{ key: string, tip: string, target: Target, cwd: string, stamp?: string }} Grant
 * @typedef {{ action: 'fetch'|'push', target: Target, commits: string[], commit: (id: string, patch?: boolean) => Promise<string>, diff: () => Promise<string> }} Review
 * @typedef {'once'|'session'|'cancel'} Decision */

const unsupported = 'Use a Git project root with a local branch and one direct GitHub.com or GitLab.com origin. No alternate push URL, credentials or rewrites.';
const oid = /^[0-9a-f]{40}$/;
/** @param {string} name */
const safeName = name => name.length <= 180 && !name.includes('..') &&
  name.split('/').every(part => /^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(part) && !part.endsWith('.') && !part.endsWith('.lock'));

/** @param {string} url */
export function gitOrigin(url) {
  const match = /^(?:git@(github\.com|gitlab\.com):|(?:ssh:\/\/git@|https:\/\/)(github\.com|gitlab\.com)\/)([a-zA-Z0-9_./-]+)$/.exec(url);
  if (!match) throw new Error(unsupported);
  const host = match[1] || match[2], path = match[3].replace(/\.git$/, '');
  if (!safeName(path) || !path.includes('/') || path.endsWith('.git') || host === 'github.com' && path.split('/').length !== 2)
    throw new Error(unsupported);
  return { host, path, url };
}

const setup = `set -eu
export LC_ALL=C PATH=/usr/bin:/bin GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_ATTR_NOSYSTEM=1
export GIT_NO_REPLACE_OBJECTS=1 GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0 GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL=''
pion_git() { /usr/bin/git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c maintenance.auto=false -c pack.threads=1 "$@"; }
`;
const snapshot = String.raw`
root=$(pion_git rev-parse --show-toplevel)
[ "$root" = "$(pwd -P)" ]
[ "$(pion_git rev-parse --is-shallow-repository)" = false ]
ref=$(pion_git symbolic-ref --quiet HEAD)
branch=$(printf '%s' "$ref" | cut -c12-)
[ "$ref" = "refs/heads/$branch" ]
head=$(pion_git rev-parse --verify HEAD)
[ "$(pion_git cat-file -t "$head")" = commit ]
track="refs/remotes/origin/$branch"
if pion_git symbolic-ref -q "$track" >/dev/null; then exit 1; fi
old=$(pion_git rev-parse --verify -q "$track" || true)
if pion_git config --get-regexp '^(remote\.origin\.(pushurl|mirror|receivepack|uploadpack|vcs)|url\..*\.(insteadof|pushinsteadof))$' >/dev/null; then exit 1; else [ $? = 1 ]; fi
printf '%s\0%s\0%s\0' "$branch" "$head" "$old"
pion_git config --local --no-includes --null --get-all remote.origin.url
pion_git config --null --get-all remote.origin.url
`;

/** @param {string} cwd @param {string} script @param {AbortSignal} signal
 * @param {Buffer|import('node:stream').Readable} [input] @param {import('node:stream').Writable} [stdout] */
async function local(cwd, script, signal, input, stdout) {
  const stop = new AbortController();
  /** @type {Buffer[]} */
  const chunks = [];
  let size = 0;
  const { exitCode } = await runSandboxed(setup + script, cwd, {
    input, timeout: 60, signal: AbortSignal.any([signal, stop.signal]), onStderr: () => {},
    ...(stdout ? { stdout } : { onData(/** @type {Buffer} */ bytes) {
      size += bytes.length;
      if (size > 8192) stop.abort(new Error('Git transfer exceeds the size limit. Use your terminal.'));
      else chunks.push(bytes);
    } }),
  });
  if (exitCode !== 0) throw new Error(script === snapshot ? unsupported : 'Git operation failed in the project sandbox.');
  return Buffer.concat(chunks);
}

/** @param {string} cwd @param {AbortSignal} signal @returns {Promise<Target>} */
export async function gitTarget(cwd, signal) {
  const git = statSync(join(cwd, '.git'));
  const repo = JSON.stringify([realpathSync(cwd), git.dev, git.ino]);
  const raw = await local(cwd, snapshot, signal);
  const [branch, head, old, url, effective, end, extra] = raw.toString().split('\0');
  if (extra !== undefined || end !== '' || url !== effective || branch === 'HEAD' || !safeName(branch) || !oid.test(head) || old && !oid.test(old))
    throw new Error(unsupported);
  return { ...gitOrigin(url), branch, head, old, repo };
}

/** @param {Access} access @param {Target} [target] */
function authorized({ cwd, session }, target) {
  requireSandbox();
  const id = session(), policy = effectivePolicy(cwd);
  if (!id || policy.gitAuth !== 'ask') throw new Error('Authenticated Git requires Git Ask in an interactive session.');
  const grants = sandboxState.allowances;
  const denied = policy.network.deniedDomains;
  if (target && (denied.some(rule => domainMatches(target.host, rule)) ||
      !allowedDomains(policy, grants).some(rule => domainMatches(target.host, rule))))
    throw new Error('Git host blocked by network policy.');
  const key = JSON.stringify([id, target?.repo, target?.url, target?.branch, policy, grants]);
  return { key, denied };
}

/** @param {Grant} grant @param {Access} access @param {Target} target */
function matches(grant, access, target) {
  return grant.tip === target.old && grant.key === authorized(access, target).key;
}

// A cheap invalidation hint for the footer only. Never read project config
// on the host. A linked worktree, nonstandard refs or uncertain metadata
// falls back to the full sandboxed check. No transfer relies on this stamp.
/** @param {string} cwd @param {string} branch */
function grantStamp(cwd, branch) {
  try {
    const dir = join(cwd, '.git');
    const git = lstatSync(dir, { bigint: true });
    if (!git.isDirectory()) return;
    const entries = [realpathSync(cwd), git.dev, git.ino];
    let path = dir;
    for (const part of ['refs', 'remotes', 'origin', ...branch.split('/').slice(0, -1)]) {
      path = join(path, part);
      const parent = lstatSync(path, { throwIfNoEntry: false });
      if (!parent?.isDirectory()) return;
    }
    for (const name of ['HEAD', 'config', 'refs/remotes/origin/' + branch, 'packed-refs', 'config.worktree', 'shallow']) {
      const file = lstatSync(join(dir, name), { bigint: true, throwIfNoEntry: false });
      if (!file && ['packed-refs', 'config.worktree', 'shallow'].includes(name)) entries.push('-');
      else if (file?.isFile()) entries.push(file.dev, file.ino, file.size, file.ctimeNs, file.mtimeNs);
      else return;
    }
    return entries.join(':');
  } catch { return undefined; }
}

/** Synchronous display check. Undefined asks the caller to revalidate.
 * @param {Grant} grant @param {Access} access */
export function grantStatus(grant, access) {
  try {
    if (access.cwd !== grant.cwd || authorized(access, grant.target).key !== grant.key) return false;
    return grant.stamp && grant.stamp === grantStamp(access.cwd, grant.target.branch) ? true : undefined;
  } catch { return false; }
}

/** @param {Grant} grant @param {Access} access @param {AbortSignal} signal */
export async function stillGranted(grant, access, signal) {
  try {
    const before = grantStamp(access.cwd, grant.target.branch);
    if (!matches(grant, access, await gitTarget(access.cwd, signal))) return false;
    const after = grantStamp(access.cwd, grant.target.branch);
    if (before !== after) return false;
    grant.stamp = after;
    return true;
  } catch { return false; }
}

/** @param {string} cwd @param {Target} target @param {string} tip @param {AbortSignal} signal */
async function track(cwd, target, tip, signal) {
  const ref = shellQuote('refs/remotes/origin/' + target.branch);
  await local(cwd, `pion_git update-ref --no-deref ${ref} ${tip} ${target.old || '0'.repeat(40)}`, signal);
}

/** @param {'push'|'fetch'} action @param {Access} access @param {Grant|undefined} prior
 * @param {(review:Review) => Promise<Decision>} approve @param {AbortSignal} signal
 * @param {typeof checkedSSH} [connect] */
export async function gitRemote(action, access, prior, approve, signal, connect = checkedSSH) {
  const { cwd } = access;
  if (action !== 'push' && action !== 'fetch') throw new Error('Choose fetch or push.');
  authorized(access);
  const target = await gitTarget(cwd, signal);
  const { head, old, branch, host } = target;
  const { key, denied } = authorized(access, target);
  const detail = { tool: 'git_remote', kind: 'git-' + action, target: host };
  const reusable = !!prior && matches(prior, access, target);
  if (action === 'push' && head === old)
    return { text: 'HEAD already matches the tracking tip. Fetch to check the remote.', grant: reusable ? prior : undefined };
  async function recheck() {
    signal.throwIfAborted();
    const now = await gitTarget(cwd, signal);
    if (JSON.stringify(now) !== JSON.stringify(target) || authorized(access, now).key !== key)
      throw new Error('Git target or permissions changed. Request a new review.');
    signal.throwIfAborted();
  }
  const repo = await transfer(target, signal);
  try {
    const commits = action === 'push' ? await repo.prepare((stdout, stop) => local(cwd,
      'pion_git pack-objects --stdout --revs', stop, Buffer.from(head + '\n'), stdout)) : [];
    const automatic = action === 'push' && reusable;
    const choice = automatic ? 'session' : await approve({ action, target, commits, diff: repo.diff, commit: repo.commit });
    if (choice !== 'once' && !(choice === 'session' && action === 'push' && old)) {
      audit(cwd, 'declined', detail);
      throw new Error('Authenticated Git cancelled.');
    }
    await recheck();
    const ssh = await connect(host, denied);
    await recheck();
    audit(cwd, 'grant', { ...detail, scope: automatic ? 'session reuse' : choice });
    let tip = head;
    if (action === 'push') await repo.push(ssh);
    else {
      const result = await repo.fetch(ssh);
      tip = result.tip;
      await recheck();
      await result.install((input, stop) => local(cwd,
        'pion_git index-pack --stdin --strict --threads=1 --max-input-size=' + MAX_PACK, stop, input));
    }
    try {
      await recheck();
      await track(cwd, target, tip, signal);
    } catch {
      throw new Error(action === 'push' ? 'Remote push succeeded but local tracking was not updated. Fetch before pushing again.'
        : 'Fetch finished but tracking was not updated. Check the branch and retry.');
    }
    const grant = choice === 'session' ? { key, tip, target, cwd, stamp: grantStamp(cwd, branch) } : undefined;
    const text = `${action === 'push' ? 'Pushed' : 'Fetched'} origin/${branch} at ${tip.slice(0, 12)}. Working tree unchanged.`;
    return { text, grant };
  } finally { repo.close(); }
}
