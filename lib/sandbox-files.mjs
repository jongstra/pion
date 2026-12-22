import { closeSync, constants, existsSync, fstatSync, ftruncateSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, dirname } from 'node:path';
import { runSandboxed, shellQuote } from './sandbox-exec.mjs';
import { sandboxState } from './sandbox-state.mjs';
import { effectivePolicy } from './policy.mjs';
import { effectiveWriteRoots } from './write-roots.mjs';
import { ENV_TEMPLATES } from './guard.mjs';
import { insideRoots, isWithin, openRealPath, sameSpelling } from './paths.mjs';
import { detectSupportedImageMimeType } from '../node_modules/@earendil-works/pi-coding-agent/dist/utils/mime.js';

// The read, write, edit and ls tools open their files inside the command sandbox.
// authorizeFile checks a path and asks the user; the file is opened later, by
// name, and a command still running may swap a folder for a symlink in
// between. In the sandbox the operating system applies the same deny rules and
// write folders to what is really opened. Pi's own code keeps the rest.

/** More than any source file. The read tool shows 50 KB of it; bash can do the rest. */
const MAX_READ_BYTES = 100 * 1024 * 1024;
const CODES = /** @type {const} */ ({ 'No such file or directory': 'ENOENT', 'Is a directory': 'EISDIR', 'Not a directory': 'ENOTDIR',
  'Permission denied': 'EACCES', 'Operation not permitted': 'EPERM', 'Read-only file system': 'EROFS' });

/** An error like node's own, from the last line a shell tool printed.
 * @param {string} verb @param {string} path @param {string} errors */
function fileError(verb, path, errors) {
  const reason = errors.trim().split('\n').at(-1)?.split(': ').at(-1) || 'unknown error';
  const code = CODES[/** @type {keyof typeof CODES} */ (reason)];
  const refused = code === 'EPERM' || code === 'EACCES' || code === 'EROFS' ? ' (refused by the sandbox or the file system)' : '';
  return Object.assign(new Error(`${code ? `${code}: ` : ''}${reason}, ${verb} '${path}'${refused}`), code ? { code } : {});
}

/** What a command in the sandbox printed. @param {string} command @param {string} path for messages @param {string} cwd
 * @param {AbortSignal | undefined} signal @param {number} limit @param {string} tooLarge the message past `limit` bytes */
async function capture(command, path, cwd, signal, limit, tooLarge) {
  /** @type {Buffer[]} */
  const chunks = [];
  let size = 0, errors = '';
  const full = new AbortController();
  let exitCode;
  try {
    ({ exitCode } = await runSandboxed(`export LC_ALL=C; ${command}`, cwd, {
      signal: signal ? AbortSignal.any([signal, full.signal]) : full.signal,
      onData: chunk => {
        size += chunk.length;
        if (size > limit) { full.abort(); return; }
        chunks.push(chunk);
      },
      onStderr: chunk => { errors = (errors + chunk.toString()).slice(-2000); },
    }));
  } catch (error) {
    if (full.signal.aborted) throw new Error(tooLarge, { cause: error });
    throw error;
  }
  if (exitCode !== 0) throw fileError('open', path, errors);
  return Buffer.concat(chunks);
}

/** @param {string} path absolute @param {string} cwd @param {AbortSignal} [signal] @param {number} [limit] @returns {Promise<Buffer>} */
export async function readInSandbox(path, cwd, signal, limit = MAX_READ_BYTES) {
  // Proof that everything arrived: an edit of a cut-off read would cut the file.
  const end = Buffer.from(`\n${randomBytes(16).toString('hex')}\n`);
  const all = await capture(`/bin/cat -- ${shellQuote(path)} && printf %s ${shellQuote(end.toString())}`, path, cwd, signal, limit + end.length,
    `'${path}' is larger than ${Math.floor(limit / 1024 / 1024)} MB. Use bash to read a part of it.`);
  if (all.length < end.length || !all.subarray(-end.length).equals(end)) throw new Error(`Reading '${path}' stopped before its end. Try again.`);
  return all.subarray(0, -end.length);
}

const MAX_LIST_BYTES = 10 * 1024 * 1024;
// Bash alone, for names with any character: a NUL after each. `/bin/ls` is there for its error.
const LIST = `/bin/ls -a . >/dev/null && shopt -s dotglob nullglob && for f in *; do
if [ -d "./$f" ]; then printf '%s/\\0' "$f"; elif [ -e "./$f" ] || [ ! -L "./$f" ]; then printf '%s\\0' "$f"; fi; done`;

/** The names in a folder, folders with a `/`, links that lead nowhere left out.
 * @param {string} path absolute @param {string} cwd @param {AbortSignal} [signal] @returns {Promise<string[]>} */
export async function listInSandbox(path, cwd, signal) {
  const end = `${randomBytes(16).toString('hex')}/`;
  const bytes = await capture(`cd -- ${shellQuote(path)} && ${LIST} && printf %s ${shellQuote(end)}`, path, cwd, signal, MAX_LIST_BYTES,
    `'${path}' has too many entries to list. Use find with a pattern.`);
  const names = bytes.toString('utf8').split('\0');
  if (names.pop() !== end) throw new Error(`Listing '${path}' stopped before its end. Try again.`);
  return names;
}

/** @param {string} path absolute @param {string | Buffer} content @param {string} cwd */
export async function writeInSandbox(path, content, cwd) {
  prepareGrantedTarget(path, cwd);
  const template = ENV_TEMPLATES.includes(basename(path).toLowerCase());
  let errors = '';
  // No abort signal and no timeout: a write that stops halfway leaves half a file.
  const { exitCode } = await runSandboxed(
    `export LC_ALL=C; /bin/mkdir -p -- ${shellQuote(dirname(path))}${template ? '' : ` && /bin/cat > ${shellQuote(path)}`}`, cwd, {
      input: Buffer.from(content), onData: () => {},
      onStderr: chunk => { errors = (errors + chunk.toString()).slice(-2000); },
    });
  if (exitCode !== 0) throw fileError('write', path, errors);
  if (!template) return;
  // Outside the sandbox nothing else holds this write to the allowed folders.
  if (!insideRoots(path, effectiveWriteRoots(effectivePolicy(cwd), sandboxState.allowances, cwd).roots)) throw new Error(`'${path}' is no longer in a folder you allowed writing to. Try again.`);
  // Nor does it know the folders closed whole. A rule that names the file itself is the one this write is an exception to.
  const file = sameSpelling(path);
  if (sandboxState.writeDenies?.map(sameSpelling).some(deny => !deny.includes('*') && deny !== file && isWithin(file, deny))) throw new Error(`'${path}' is in a folder that is closed for writing.`);
  writeTemplate(path, content);
}

/** `.env.example` and the like. The sandbox closes every `.env.*` to writing
 * and has no exceptions, so this one file is opened here, without following a
 * link anywhere in its path. The approved path is a real path and has none.
 * @param {string} path @param {string | Buffer} content */
export function writeTemplate(path, content) {
  // A command may have put a pipe or a device under this name: never wait for
  // its other end, and write to a file only.
  const fd = openRealPath(path, constants.O_WRONLY | constants.O_CREAT | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`'${path}' is not a regular file.`);
    ftruncateSync(fd);
    writeFileSync(fd, content);
  } finally { closeSync(fd); }
}

/** Linux can only open an existing path for writing in the sandbox. When the
 * user granted one that is not there yet, make it: the file itself, or the
 * granted folder. Such a place is closed to commands, so none can swap it.
 * @param {string} path @param {string} cwd @param {NodeJS.Platform} [platform] */
export function prepareGrantedTarget(path, cwd, platform = process.platform) {
  if (platform !== 'linux') return;
  const roots = effectiveWriteRoots(effectivePolicy(cwd), sandboxState.allowances, cwd).roots.filter(root => !root.includes('*') && insideRoots(path, [root]));
  if (!roots.length || roots.some(root => existsSync(root))) return;
  const root = roots.sort((a, b) => a.length - b.length)[0];
  if (root !== path) { mkdirSync(root, { recursive: true }); return; }
  mkdirSync(dirname(path), { recursive: true });
  closeSync(openSync(path, 'wx'));
}

/** If the approved file disappears, Pi may try another spelling.
 * @param {string} path @param {string} checked */
function requireCheckedPath(path, checked) {
  if (path !== checked) throw new Error('Pion: file path changed after authorization. Retry the tool call.');
}

/** Reuse the same bytes for access, image detection and content.
 * @param {string} cwd @param {string} checked @param {AbortSignal} [signal] */
function reader(cwd, checked, signal) {
  /** @type {Promise<Buffer> | undefined} */
  let bytes;
  const readFile = async (/** @type {string} */ path) => {
    requireCheckedPath(path, checked);
    return bytes ??= readInSandbox(path, cwd, signal);
  };
  return { readFile, access: async (/** @type {string} */ path) => { await readFile(path); } };
}

/** @param {string} cwd @param {string} checked @param {AbortSignal} [signal]
 * @returns {import('@earendil-works/pi-coding-agent').ReadOperations} */
export function readOperations(cwd, checked, signal) {
  const file = reader(cwd, checked, signal);
  return { ...file, detectImageMimeType: async path => detectSupportedImageMimeType((await file.readFile(path)).subarray(0, 4100)) };
}

/** @param {string} cwd @param {string} checked @param {AbortSignal} [signal]
 * @param {(snapshot: Buffer) => void} [onRead] Keep the bytes Pi matched for diagnostics without reopening the file.
 * @returns {import('@earendil-works/pi-coding-agent').EditOperations} */
export function editOperations(cwd, checked, signal, onRead) {
  const file = reader(cwd, checked, signal);
  return {
    access: file.access,
    async readFile(path) {
      const snapshot = await file.readFile(path);
      onRead?.(snapshot);
      return snapshot;
    },
    async writeFile(path, content) {
      requireCheckedPath(path, checked);
      await writeInSandbox(path, content, cwd);
    },
  };
}

/** For one write call. Parent folders are made with the file, in one command.
 * @param {string} cwd @returns {import('@earendil-works/pi-coding-agent').WriteOperations} */
export function writeOperations(cwd) {
  return { mkdir: async () => {}, writeFile: (path, content) => writeInSandbox(path, content, cwd) };
}
