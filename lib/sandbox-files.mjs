import { closeSync, constants, existsSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';
import { createHash, randomBytes } from 'node:crypto';
import { basename, dirname } from 'node:path';
import { runSandboxed, shellQuote } from './sandbox-exec.mjs';
import { requireSandbox, sandboxState } from './sandbox-state.mjs';
import { recheckWrite } from './authorize.mjs';
import { checkStamp, fileStamp, writeConflict } from './file-stamp.mjs';
import { effectivePolicy } from './policy.mjs';
import { effectiveWriteRoots } from './write-roots.mjs';
import { ENV_TEMPLATES } from './guard.mjs';
import { gone, insideRoots, isWithin, openRealPath, sameSpelling } from './paths.mjs';
import { detectSupportedImageMimeType } from './pi-tools.mjs';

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
  if (reason.endsWith('.')) return new Error(`${reason} (${verb} '${path}')`);
  const code = CODES[/** @type {keyof typeof CODES} */ (reason)];
  const refused = code === 'EPERM' || code === 'EACCES' || code === 'EROFS' ? ' (refused by the sandbox or the file system)' : '';
  const hint = verb === 'open' && code === 'ENOENT' ? '. Check the parent directory or search for the filename before retrying.'
    : verb === 'write' && (refused || reason === 'Device or resource busy')
      ? '. Atomic saves need a writable parent folder. A file-only mount cannot be replaced.' : '';
  return Object.assign(new Error(`${code ? `${code}: ` : ''}${reason}, ${verb} '${path}'${refused}${hint}`), code ? { code } : {});
}

/** @param {string} command @param {string} path for messages @param {string} cwd
 * @param {AbortSignal | undefined} signal @param {number} limit @param {string} tooLarge
 * @param {PassThrough} [input] An edit sends its replacement after reading.
 * @returns {AsyncGenerator<Buffer>} */
async function* capture(command, path, cwd, signal, limit, tooLarge, input) {
  const stdout = new PassThrough();
  const stop = new AbortController();
  // A file can become a pipe between the type check and open. Bound
  // inactivity, allowing a large file on a slow volume to keep progressing.
  const idle = setTimeout(() => stop.abort(new Error(`Reading '${path}' stalled for 30 seconds.`)), 30_000).unref();
  let errors = '', size = 0;
  // Handle rejection immediately, even while the consumer is inspecting the
  // image header. A failed command must never look like a successful EOF.
  const done = runSandboxed(`export LC_ALL=C; ${command}`, cwd, {
    signal: signal ? AbortSignal.any([signal, stop.signal]) : stop.signal, stdout, input,
    onStderr: chunk => { errors = (errors + chunk.toString()).slice(-2000); },
  }).catch((/** @type {unknown} */ error) => ({ error })).finally(() => stdout.end());
  try {
    for await (const chunk of stdout) {
      idle.refresh();
      size += chunk.length;
      if (size > limit) throw new Error(tooLarge);
      yield chunk;
    }
    const result = await done;
    if ('error' in result) throw result.error;
    if (result.exitCode !== 0) throw fileError(input?.writableEnded ? 'write' : 'open', path, errors);
  } finally {
    clearTimeout(idle);
    stop.abort();
    await done;
  }
}

/** @param {AsyncIterable<Buffer>} source */
async function collect(source) {
  const chunks = [];
  for await (const chunk of source) chunks.push(chunk);
  return Buffer.concat(chunks);
}

const HEADER_BYTES = 4100; // Pi's image detector
const regularFile = `if [ -d "$file" ]; then
  echo 'Is a directory' >&2
  exit 1
elif [ -L "$file" ] || { [ -e "$file" ] && [ ! -f "$file" ]; }; then
  echo 'Only regular files can be read or edited' >&2
  exit 1
fi`;
const endMarker = () => Buffer.from(`\n${randomBytes(16).toString('hex')}\n`);
/** @param {string} path @param {number} limit */
const tooLarge = (path, limit) => `'${path}' is larger than ${Math.floor(limit / 1024 / 1024)} MB. Use bash to read a part of it.`;
/** One sandbox open. Hold back the end marker and make the first chunk
 * large enough for image detection unless the file itself is shorter.
 * @param {string} path @param {string} cwd @param {AbortSignal} [signal] @param {number} [limit]
 * @returns {AsyncGenerator<Buffer>} */
async function* fileChunks(path, cwd, signal, limit = MAX_READ_BYTES) {
  const end = endMarker();
  const command = `file=${shellQuote(path)}
${regularFile}
/bin/cat -- "$file" && printf %s ${shellQuote(end.toString())}`;
  /** @type {Buffer} */
  let tail = Buffer.alloc(0);
  let started = false;
  for await (const chunk of capture(command, path, cwd, signal, limit + end.length, tooLarge(path, limit))) {
    // Once a full marker fits in the new chunk, the preceding one is all
    // file data. Pass it through without copying large buffers.
    if (started && chunk.length >= end.length) {
      yield tail;
      tail = chunk;
      continue;
    }
    tail = tail.length ? Buffer.concat([tail, chunk]) : chunk;
    if (tail.length >= HEADER_BYTES + end.length) {
      yield tail.subarray(0, -end.length);
      tail = tail.subarray(-end.length);
      started = true;
    }
  }
  if (!tail.subarray(-end.length).equals(end)) throw new Error(`Reading '${path}' stopped before its end. Try again.`);
  if (tail.length > end.length) yield tail.subarray(0, -end.length);
}

/** Read a complete, verified snapshot.
 * @param {string} path absolute @param {string} cwd @param {AbortSignal} [signal] @param {number} [limit] */
export function readInSandbox(path, cwd, signal, limit = MAX_READ_BYTES) {
  return collect(fileChunks(path, cwd, signal, limit));
}

const MAX_LIST_BYTES = 10 * 1024 * 1024;
// Bash alone, for names with any character: a NUL after each. `/bin/ls` is there for its error.
const LIST = `/bin/ls -a . >/dev/null && shopt -s dotglob nullglob && for f in *; do
if [ -d "./$f" ]; then printf '%s/\\0' "$f"; elif [ -e "./$f" ] || [ ! -L "./$f" ]; then printf '%s\\0' "$f"; fi; done`;

/** The names in a folder, folders with a `/`, links that lead nowhere left out.
 * @param {string} path absolute @param {string} cwd @param {AbortSignal} [signal] @returns {Promise<string[]>} */
export async function listInSandbox(path, cwd, signal) {
  const end = `${randomBytes(16).toString('hex')}/`;
  const bytes = await collect(capture(`cd -- ${shellQuote(path)} && ${LIST} && printf %s ${shellQuote(end)}`, path, cwd, signal, MAX_LIST_BYTES,
    `'${path}' has too many entries to list. Use find with a pattern.`));
  const names = bytes.toString('utf8').split('\0');
  if (names.pop() !== end) throw new Error(`Listing '${path}' stopped before its end. Try again.`);
  return names;
}

const writer = fileURLToPath(new URL('./save-file.mjs', import.meta.url));
/** @param {string} path */
const saveCommand = path => [process.execPath, writer, path].map(shellQuote).join(' ');

/** @param {string} path absolute @param {string | Buffer} content @param {string} cwd
 * @param {AbortSignal} [signal] @param {string} [stamp] */
export async function writeInSandbox(path, content, cwd, signal, stamp) {
  signal?.throwIfAborted();
  sandboxState.runSignal?.throwIfAborted();
  prepareGrantedTarget(path, cwd);
  const template = ENV_TEMPLATES.includes(basename(path).toLowerCase());
  const input = template ? undefined : Buffer.isBuffer(content) ? content : Buffer.from(content);
  let errors = '';
  const command = input ? saveCommand(path) + ' ' + input.length + (stamp ? ' write ' + shellQuote(stamp) : '')
    : '/bin/mkdir -p -- ' + shellQuote(dirname(path));
  const { exitCode } = await runSandboxed('export LC_ALL=C; ' + command, cwd, {
    input, signal, onData: () => {},
    onStderr: chunk => { errors = (errors + chunk.toString()).slice(-2000); },
  });
  if (exitCode !== 0) throw fileError('write', path, errors);
  if (!template) return;
  // Outside the sandbox nothing else holds this write to the allowed folders.
  if (!insideRoots(path, effectiveWriteRoots(effectivePolicy(cwd), sandboxState.allowances, cwd).roots)) throw new Error(`'${path}' is no longer in a folder you allowed writing to. Try again.`);
  // Nor does it know the folders closed whole. A rule that names the file itself is the one this write is an exception to.
  const file = sameSpelling(path);
  if (sandboxState.writeDenies?.map(sameSpelling).some(deny => !deny.includes('*') && deny !== file && isWithin(file, deny))) throw new Error(`'${path}' is in a folder that is closed for writing.`);
  signal?.throwIfAborted();
  sandboxState.runSignal?.throwIfAborted();
  writeTemplate(path, content, stamp);
}

/** `.env.example` and the like. The sandbox closes every `.env.*` to writing
 * and has no exceptions, so this one file is opened here, without following a
 * link anywhere in its path. The approved path is a real path and has none.
 * @param {string} path @param {string | Buffer} content @param {string} [stamp] */
export function writeTemplate(path, content, stamp) {
  // A command may have put a pipe or a device under this name: never wait for
  // its other end, and write to a file only.
  const create = stamp === 'absent' ? constants.O_CREAT | constants.O_EXCL : stamp ? 0 : constants.O_CREAT;
  let fd;
  try { fd = openRealPath(path, constants.O_WRONLY | create | constants.O_NONBLOCK); }
  catch (error) {
    if (stamp && (gone(error) || /** @type {NodeJS.ErrnoException} */ (error).code === 'EEXIST')) throw writeConflict();
    throw error;
  }
  try {
    const info = fstatSync(fd, { bigint: true });
    if (stamp && stamp !== 'absent') checkStamp(info, stamp);
    if (!info.isFile()) throw new Error(`'${path}' is not a regular file.`);
    if (info.nlink !== 1n) throw new Error('Cannot replace a file with multiple hard links');
    writeFileSync(fd, content);
    ftruncateSync(fd, Buffer.byteLength(content));
  } finally { closeSync(fd); }
}

/** Linux can only bind an existing path. Create a missing granted folder,
 * never an empty destination file. A file mount cannot be renamed over.
 * @param {string} path @param {string} cwd @param {NodeJS.Platform} [platform] */
export function prepareGrantedTarget(path, cwd, platform = process.platform) {
  if (platform !== 'linux') return;
  const roots = effectiveWriteRoots(effectivePolicy(cwd), sandboxState.allowances, cwd).roots.filter(root => !root.includes('*') && insideRoots(path, [root]));
  if (!roots.length || roots.some(root => existsSync(root))) return;
  const root = roots.sort((a, b) => a.length - b.length)[0];
  if (root === path) throw new Error('Atomic saves need a writable parent folder. A file-only grant cannot replace this path.');
  mkdirSync(root, { recursive: true });
}

/** If the approved file disappears, Pi may try another spelling.
 * @param {string} path @param {string} checked */
function requireCheckedPath(path, checked) {
  if (path !== checked) throw new Error('Pion: file path changed after authorization. Retry the tool call.');
}

/** Pi checks access and image type before consuming the file once. Reuse
 * that first chunk, then stream text through Pi's line selector. Only images
 * and ranges that require whole-file slicing take the buffered path.
 * @param {string} cwd @param {string} checked @param {AbortSignal} [signal]
 * @returns {import('@earendil-works/pi-coding-agent').ReadOperations} */
export function readOperations(cwd, checked, signal) {
  const file = fileChunks(checked, cwd, signal);
  /** @type {Promise<Buffer> | undefined} */
  let first;
  const header = async (/** @type {string} */ path) => {
    requireCheckedPath(path, checked);
    return first ??= file.next().then(part => part.done ? Buffer.alloc(0) : part.value);
  };
  async function* contents(/** @type {string} */ path) {
    try {
      yield await header(path);
      yield* file;
    } finally { await file.return(undefined); }
  }
  return {
    access: async path => { await header(path); },
    detectImageMimeType: async path => detectSupportedImageMimeType((await header(path)).subarray(0, HEADER_BYTES)),
    createReadStream: contents,
    readFile: path => collect(contents(path)),
  };
}

/** Pause at the end marker instead of EOF. The same sandbox waits for Pi
 * to match the edit, and is closed without a write if the match fails.
 * @param {AsyncGenerator<Buffer>} output @param {Buffer} end @param {string} path */
async function editSnapshot(output, end, path) {
  const chunks = [];
  let size = 0;
  /** @type {Buffer} */
  let tail = Buffer.alloc(0);
  for (;;) {
    const { value, done } = await output.next();
    if (done) throw new Error(`Reading '${path}' stopped before its end. Try again.`);
    size += value.length;
    chunks.push(value);
    tail = (value.length >= end.length ? value : Buffer.concat([tail, value])).subarray(-end.length);
    if (tail.equals(end)) return Buffer.concat(chunks, size - end.length);
  }
}

/** One sandbox per ordinary edit. Descriptor 3 pins the original file. Only
 * a successful match starts Node, with both byte counts as arguments and
 * the original digest followed by the replacement on stdin.
 * @param {string} path @param {string} cwd @param {AbortSignal} signal */
function openEdit(path, cwd, signal) {
  const input = new PassThrough();
  const end = endMarker();
  // Use a relative filename for the redirection so bash treats it literally,
  // including names under /dev. Don't wait for the other end of a named pipe.
  const command = `cd -- ${shellQuote(dirname(path))} || exit 1
file=${shellQuote('./' + basename(path))}
${regularFile}
exec 3<"$file" && /bin/cat <&3 && printf %s ${shellQuote(end.toString())} &&
IFS=' ' read -r size original && exec ${saveCommand(path)} "$size" "$original"`;
  const output = capture(command, path, cwd, signal, MAX_READ_BYTES + end.length, tooLarge(path, MAX_READ_BYTES), input);
  return {
    read: () => editSnapshot(output, end, path),
    /** @param {Buffer} original @param {string} content */
    async save(original, content) {
      if (input.destroyed || input.writableEnded) throw new Error('Edit already closed. Read the file again.');
      const bytes = Buffer.from(content);
      input.write(`${bytes.length} ${original.length}\n`);
      input.write(createHash('sha256').update(original).digest());
      input.end(bytes);
      if (!(await output.next()).done) throw new Error('Unexpected output during save.');
    },
    async close() {
      input.destroy();
      await output.return(undefined);
    },
  };
}

/** @param {string} cwd @param {string} checked @param {AbortSignal} [signal]
 * @param {(snapshot: Buffer) => void} [onRead] Keep the bytes Pi matched for diagnostics without reopening the file.
 * @returns {import('@earendil-works/pi-coding-agent').EditOperations & {close: () => Promise<void>}} */
export function editOperations(cwd, checked, signal, onRead) {
  const rules = sandboxState.edits.signal;
  const active = signal ? AbortSignal.any([rules, signal]) : rules;
  const edit = ENV_TEMPLATES.includes(basename(checked).toLowerCase()) ? undefined : openEdit(checked, cwd, active);
  // Templates are saved in place. Record the version before the sandbox
  // reads it, then check the opened descriptor before writing any bytes.
  /** @type {string | undefined} */
  let templateStamp;
  /** @type {Promise<Buffer> | undefined} */
  let bytes;
  const read = async (/** @type {string} */ path) => {
    requireCheckedPath(path, checked);
    if (!edit && !bytes) templateStamp = fileStamp(lstatSync(path, { bigint: true }));
    return bytes ??= edit ? edit.read() : readInSandbox(path, cwd, active);
  };
  return {
    async close() { await edit?.close(); },
    access: async path => { await read(path); },
    async readFile(path) {
      const snapshot = await read(path);
      onRead?.(snapshot);
      return snapshot;
    },
    async writeFile(path, content) {
      requireCheckedPath(path, checked);
      if (!bytes) throw new Error('Edit requires the original file. Read it again.');
      const original = await bytes;
      requireSandbox();
      active.throwIfAborted();
      recheckWrite('edit', path, cwd);
      if (edit) await edit.save(original, content);
      else await writeInSandbox(path, content, cwd, active, templateStamp);
    },
  };
}

/** For one write call. Parent folders are made with the file, in one command.
 * @param {string} cwd @param {AbortSignal | undefined} signal @param {{path: string, stamp: string}} expected
 * @returns {import('@earendil-works/pi-coding-agent').WriteOperations} */
export function writeOperations(cwd, signal, expected) {
  return {
    mkdir: async () => {},
    async writeFile(path, content) {
      requireCheckedPath(path, expected.path);
      requireSandbox();
      recheckWrite('write', path, cwd);
      await writeInSandbox(path, content, cwd, signal, expected.stamp);
    },
  };
}
