// Read-only working tree review. Status is evidence about files on disk,
// never proof of which process changed them.
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { cannotBeShown, visible } from './display.mjs';
import { isWithin, present } from './paths.mjs';
import { runSandboxed, shellQuote } from './sandbox-exec.mjs';
import { readInSandbox } from './sandbox-files.mjs';

export const MAX_PATHS = 250;
const MAX_BYTES = 128 * 1024;
const outputLimit = new Error('Git output exceeded the review limit');
const decode = (/** @type {Buffer} */ data) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
const digest = (/** @type {string} */ name) => createHash('sha256').update(name).digest('hex').slice(0, 24);

// A normal git status can run a clean filter or filesystem monitor from
// .git/config. Ask Git only for locations, object format and HEAD there.
// Read the index and objects through a temporary Git directory with no local settings,
// hooks, filters, submodule traversal, optional writes or lazy network fetch.
const VIEW = String.raw`
set -eu
export LC_ALL=C GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0 GIT_NO_LAZY_FETCH=1
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_ATTR_NOSYSTEM=1 GIT_NO_REPLACE_OBJECTS=1
paths=$(git rev-parse --show-toplevel --show-prefix --show-object-format --path-format=absolute --git-path index --git-path objects --git-path info/exclude)
# Keep the empty prefix at the root. Reject ambiguous paths containing newlines.
{
  IFS= read -r root
  IFS= read -r prefix
  IFS= read -r format
  IFS= read -r index
  IFS= read -r objects
  IFS= read -r exclude
  if IFS= read -r extra; then exit 1; fi
} <<< "$paths"
head=$(git rev-parse --verify -q HEAD || true)
view=$(mktemp -d "$TMPDIR/pion-status.XXXXXXXX")
trap 'rm -f -- "$view/HEAD" "$view/config" "$view/info/exclude"; rmdir "$view/refs" "$view/info" "$view"' EXIT
mkdir "$view/refs" "$view/info"
case "$format" in
  sha1) ;;
  sha256) printf '[core]\nrepositoryFormatVersion = 1\n[extensions]\nobjectFormat = sha256\n' > "$view/config" ;;
  *) exit 1 ;;
esac
if [ -n "$head" ]; then printf '%s\n' "$head"; else printf 'ref: refs/heads/unborn\n'; fi > "$view/HEAD"
export GIT_DIR="$view" GIT_WORK_TREE="$root" GIT_INDEX_FILE="$index" GIT_OBJECT_DIRECTORY="$objects"
`;

/** @param {string} cwd @param {string} command @param {AbortController} [stop] */
async function gitView(cwd, command, stop = new AbortController()) {
  /** @type {Buffer[]} */
  const chunks = [];
  let size = 0;
  const { exitCode } = await runSandboxed(VIEW + command, cwd, {
    timeout: 3, signal: stop.signal, onStderr: () => {},
    onData(bytes) {
      size += bytes.length;
      if (size > MAX_BYTES) stop.abort(outputLimit);
      else chunks.push(bytes);
    },
  });
  if (exitCode !== 0) throw new Error('Git comparison unavailable');
  return decode(Buffer.concat(chunks));
}

/** @typedef {{head: string, files: Map<string, string>}} Snapshot
 * @typedef {{head: string, dirty: string[]}} Baseline
 * @param {string} cwd @param {string} [target] Absolute, read-approved path for a single-file review.
 * @returns {Promise<Snapshot | 'too-large' | undefined>} */
export async function gitStatus(cwd, target) {
  if (target !== undefined && (target === cwd || !isWithin(target, cwd))) return;
  const spec = target === undefined ? '.' : relative(cwd, target);
  let at = cwd;
  while (!present(join(at, '.git'))) {
    if (at === dirname(at)) return;
    at = dirname(at);
  }
  try {
    const data = await gitView(cwd, String.raw`printf '%s\0%s\0' "$head" "$prefix"
# Keep Git's default user ignore file too. Setting core.excludesFile would replace it.
if [ -f "$exclude" ] && [ ! -L "$exclude" ]; then ln -s "$exclude" "$view/info/exclude"; fi
git --literal-pathspecs status --porcelain=v1 -z --no-renames --untracked-files=all --ignore-submodules=all -- ${shellQuote(spec)}`);
    const [head, prefix, ...entries] = data.split('\0');
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})?$/.test(head) || entries.pop() !== '') return;
    if (entries.length > MAX_PATHS) return 'too-large';
    const files = new Map();
    for (const entry of entries) {
      const path = entry.slice(3);
      if (entry[2] !== ' ' || !path.startsWith(prefix)) return;
      const name = path.slice(prefix.length);
      if (!name || isAbsolute(name) || !isWithin(resolve(cwd, name), cwd)) return;
      if (target !== undefined && name !== spec) continue;
      // Staged deletion followed by an untracked replacement at the same path.
      files.set(name, files.has(name) ? 'DM' : entry.slice(0, 2));
    }
    return { head, files };
  } catch (error) {
    // A failed or partial scan must never look clean.
    return error === outputLimit ? 'too-large' : undefined;
  }
}

/** Keep unrelated filenames out of saved sessions. @param {string} cwd */
export async function baseline(cwd) {
  const status = await gitStatus(cwd);
  if (status && status !== 'too-large') return { head: status.head, dirty: [...status.files.keys()].map(digest) };
}

/** @param {string} code */
function label(code) {
  if (code === '??') return 'untracked';
  if (code === 'DM') return 'replaced · deletion staged';
  if (/U|AA|DD/.test(code)) return 'conflict';
  const state = code.includes('D') ? 'deleted' : code.includes('A') ? 'added' : 'modified';
  return state + (code[0] === ' ' ? '' : code[1] === ' ' ? ' · staged' : ' · partly staged');
}

/** @param {string} cwd @param {Set<string>} touched @param {Baseline | undefined} before
 * @param {Snapshot | 'too-large' | undefined} status @param {(path: string)=>boolean} allowed */
export function changeReview(cwd, touched, before, status, allowed) {
  const now = status === 'too-large' ? undefined : status;
  const known = before && now && before.head === now.head ? new Set(before.dirty) : undefined;
  const sections = ['Pion wrote or edited', 'Already changed before work began', known ? 'Other changes · shell or external' : 'Other working tree changes'];
  /** @type {{path: string, label: string, source: string}[][]} */
  const rows = [[], [], []];
  let hidden = 0;
  const paths = new Set([...touched, ...[...now?.files.keys() ?? []].map(name => resolve(cwd, name))]);
  for (const path of paths) {
    if (cannotBeShown(path) || !allowed(path)) { hidden++; continue; }
    const name = relative(cwd, path);
    const code = now?.files.get(name);
    const prior = known?.has(digest(name));
    const section = touched.has(path) ? 0 : prior ? 1 : 2;
    const state = code ? label(code) : !now || !isWithin(path, cwd) ? 'Git state unknown' : 'no listed change';
    const source = section === 0 ? 'Pion' : prior ? 'Earlier' : 'Other';
    rows[section].push({ path, source, label: visible(name) + ' · ' + state + (section === 0 && prior ? ' · pre-existing' : '') });
  }
  const lines = ['Session changes'];
  if (status === 'too-large') lines.push(`Git summary too large (over ${MAX_PATHS} paths or ${MAX_BYTES / 1024} KiB). Only recorded file tools are shown.`);
  else if (!now) lines.push('Git status unavailable. Only recorded file tools are shown.');
  else if (!known) lines.push(before ? 'HEAD changed. Earlier work cannot be separated.' : 'No starting snapshot. Changes may predate this session.');
  for (const [i, group] of rows.entries()) {
    if (!group.length) continue;
    group.sort((a, b) => a.label < b.label ? -1 : a.label > b.label ? 1 : 0);
    lines.push(sections[i], ...group.slice(0, 20).map(row => '  ' + row.label));
    if (group.length > 20) lines.push('  … ' + (group.length - 20) + ' more');
  }
  if (rows.some(group => group.length > 20)) lines.push('/changes --all · Browse all listed files.');
  if (now && !paths.size) lines.push('No file changes to show.');
  else if (!touched.size) lines.push('No edits recorded from Pion file tools.');
  if (hidden) lines.push('Some paths are hidden by current permissions or cannot be displayed.');
  if (touched.size >= MAX_PATHS) lines.push('File history limited to the first ' + MAX_PATHS + ' paths.');
  if (status === 'too-large' || now?.files.size || (!now && touched.size)) lines.push('/changes <path> · Compare with HEAD, including earlier edits.');
  return { summary: lines.join('\n'), files: rows.flat() };
}

/** Reject an unsuitable side as soon as it arrives. @param {string} text */
function smallText(text) {
  if (text.includes('\0') || text.split('\n', 2001).length > 2000) throw new Error('Not a small text file');
  return text;
}

/** Return a single file pair, never a recursive or pattern-selected diff.
 * @param {string} cwd @param {string} path @param {Snapshot} now */
export async function filePair(cwd, path, now) {
  const name = relative(cwd, path), code = now.files.get(name);
  if (!code || !isWithin(path, cwd) || cannotBeShown(name)) throw new Error('No matching change');
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.size > MAX_BYTES)) throw new Error('Not a small regular file');
  // Both reads refer to this one approved path and the commit captured by status.
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(3000)]);
  // In a merge conflict the first letter describes our side. AA and AU
  // are additions on our branch, so their contents are already in HEAD.
  const added = code === ' A' || code.startsWith('A') && code !== 'AA' && code !== 'AU';
  const missing = ['??', 'DD', 'DU', 'UA'].includes(code);
  const reads = [
    stat ? readInSandbox(path, cwd, signal, MAX_BYTES).then(decode).then(smallText) : '',
    !now.head || added || missing ? '' :
      gitView(cwd, 'git cat-file blob ' + shellQuote(now.head + ':./' + name), stop).then(smallText),
  ];
  try {
    const [current, previous] = await Promise.all(reads);
    return { previous, current };
  } catch (error) {
    // Don't leave the other command running or its sandbox mounts in use.
    stop.abort();
    await Promise.allSettled(reads);
    throw error;
  }
}
