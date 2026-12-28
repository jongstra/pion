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

/** @typedef {{previous: string, current: string}} Pair
 * @typedef {{head: string, files: Map<string, string>, pointers?: Map<string, Pair>, submodules?: boolean}} Snapshot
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
git --literal-pathspecs status --porcelain=v1 -z --no-renames --untracked-files=all --ignore-submodules=all -- ${shellQuote(spec)}
# Status hides staged submodule commits too. Compare only the parent index to
# HEAD. Never ask status to enter a nested repository or inspect its files.
printf '\0'
if [ -f "$root/.gitmodules" ]; then printf '1'; fi
printf '\0'
git --literal-pathspecs diff --cached --raw -z --no-abbrev --no-renames --no-ext-diff --no-textconv --ignore-submodules=dirty -- ${shellQuote(spec)}`);
    const [head, prefix, ...entries] = data.split('\0');
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})?$/.test(head) || entries.pop() !== '') return;
    const split = entries.indexOf('');
    if (split < 0) return;
    const [, modules, ...staged] = entries.splice(split);
    if ((modules !== '' && modules !== '1') || staged.length % 2) return;
    if (entries.length > MAX_PATHS) return 'too-large';
    const pointers = new Map();
    const files = new Map();
    const localName = (/** @type {string} */ path) => {
      const name = path.slice(prefix.length);
      if (!path.startsWith(prefix) || !name || isAbsolute(name) || !isWithin(resolve(cwd, name), cwd)) throw new Error('Invalid Git path');
      return name;
    };
    for (const entry of entries) {
      if (entry[2] !== ' ') return;
      // An untracked nested repository ends in /. A staged gitlink
      // deletion can leave that exact directory in the working tree.
      const name = localName(entry.slice(3).replace(/\/$/, ''));
      if (target !== undefined && name !== spec) continue;
      // Staged deletion followed by an untracked replacement at the same path.
      files.set(name, files.has(name) ? 'DM' : entry.slice(0, 2));
    }
    for (let i = 0; i < staged.length; i += 2) {
      const record = /^:(\d{6}) (\d{6}) ([a-f0-9]{40}|[a-f0-9]{64}) ([a-f0-9]{40}|[a-f0-9]{64}) ([A-Z])$/.exec(staged[i]);
      if (!record) return;
      const [, from, to, oldId, newId, code] = record;
      if (from !== '160000' && to !== '160000') continue;
      const name = localName(staged[i + 1]);
      if (target !== undefined && name !== spec) continue;
      if (!files.has(name) || files.get(name) === '??') files.set(name, code + ' ');
      if (files.size > MAX_PATHS) return 'too-large';
      if (code !== 'U') pointers.set(name, { previous: objectLine(from, oldId), current: objectLine(to, newId) });
    }
    return { head, files, pointers, submodules: modules === '1' || pointers.size > 0 };
  } catch (error) {
    // A failed or partial scan must never look clean.
    return error === outputLimit ? 'too-large' : undefined;
  }
}

/** A pointer can replace a regular file or vice versa. Describe both index
 * entries without opening either path. @param {string} mode @param {string} id */
function objectLine(mode, id) {
  if (mode === '000000') return '';
  return (mode === '160000' ? 'Subproject commit ' : 'Blob ') + id + '\n';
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
    const state = code ? (now?.pointers?.has(name) ? 'submodule · ' : '') + label(code)
      : !now || !isWithin(path, cwd) ? 'Git state unknown' : 'no listed change';
    const source = section === 0 ? 'Pion' : prior ? 'Earlier' : 'Other';
    rows[section].push({ path, source, label: visible(name) + ' · ' + state + (section === 0 && prior ? ' · pre-existing' : '') });
  }
  const lines = ['Session changes'];
  if (now?.submodules) lines.push('Submodules show staged pointers only. Inner files are excluded.');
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
  const pointer = now.pointers?.get(name);
  if (pointer) return pointer;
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
