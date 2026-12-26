// Run only as a child of runSandboxed. No project imports, shell hooks or
// content in argv. Receive the whole proposal before touching the directory.
import { accessSync, closeSync, constants, fchmodSync, fchownSync, fstatSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readFileSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { basename, dirname } from 'node:path';
import { getSystemErrorMessage } from 'node:util';
import { checkStamp, fileStamp } from './file-stamp.mjs';

/** @param {import('node:fs').BigIntStats | undefined} a @param {import('node:fs').BigIntStats | undefined} b */
function unchanged(a, b) {
  return fileStamp(a) === fileStamp(b);
}

/** Descriptor 3 is the file cat read. Check the same bytes with positional
 * reads, bounded by the snapshot size even if another process keeps writing.
 * @param {import('node:fs').BigIntStats | undefined} target @param {number} size @param {Buffer} digest */
function checkOriginal(target, size, digest) {
  const file = fstatSync(3, { bigint: true });
  const conflict = new Error('File changed during edit. Read it again.');
  if (!unchanged(file, target) || file.size !== BigInt(size)) throw conflict;
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(Math.min(size, 64 * 1024));
  let offset = 0;
  while (offset < size) {
    const count = readSync(3, buffer, 0, Math.min(buffer.length, size - offset), offset);
    if (!count) throw conflict;
    hash.update(buffer.subarray(0, count));
    offset += count;
  }
  if (!hash.digest().equals(digest)) throw conflict;
  closeSync(3);
}

/** @param {string} path @param {number} size @param {string} [originalSize] @param {string} [expected] */
function save(path, size, originalSize, expected) {
  const data = readFileSync(0);
  const header = originalSize === undefined ? 0 : 32; // SHA-256 of the bytes Pi matched
  if (data.length !== header + size) throw new Error('Incomplete file contents. Try again.');
  const input = data.subarray(header);
  const folder = dirname(path), name = basename(path);
  if (originalSize === undefined) mkdirSync(folder, { recursive: true });
  // Pin the parent for creation, verification, replacement and cleanup.
  process.chdir(folder);
  const target = () => lstatSync(name, { bigint: true, throwIfNoEntry: false });
  const old = target();
  if (expected !== undefined) checkStamp(old, expected);
  if (old) {
    if (old.isDirectory()) throw new Error('Is a directory');
    if (!old.isFile()) throw new Error('Only regular files can be replaced');
    if (old.nlink !== 1n) throw new Error('Cannot replace a file with multiple hard links');
    // A writable directory alone would let rename replace a read-only file.
    accessSync(name, constants.W_OK);
  }
  if (originalSize !== undefined) checkOriginal(old, Number(originalSize), data.subarray(0, header));
  const temp = '.pion-' + randomBytes(16).toString('hex') + '.tmp';
  const fd = openSync(temp, 'wx', 0o600);
  try {
    let staged;
    try {
      writeFileSync(fd, input);
      const owner = fstatSync(fd, { bigint: true });
      if (old && (old.uid !== owner.uid || old.gid !== owner.gid)) {
        fchownSync(fd, Number(old.uid), Number(old.gid));
      }
      fchmodSync(fd, old ? Number(old.mode & 0o777n) : 0o666 & ~process.umask());
      fsyncSync(fd);
      staged = fstatSync(fd, { bigint: true });
      if (staged.size !== BigInt(size) || staged.nlink !== 1n) throw new Error('Incomplete staged file');
    } finally { closeSync(fd); }
    const ready = lstatSync(temp, { bigint: true });
    if (!unchanged(staged, ready)) {
      throw new Error('Staged file changed during save. Try again.');
    }
    const now = target();
    if (!unchanged(old, now)) {
      throw new Error('File changed during save. Read it again.');
    }
    renameSync(temp, name);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* preserve the original error */ }
    throw error;
  }
}

try {
  // A file-size limit should report EFBIG so the staging file is cleaned up.
  process.on('SIGXFSZ', () => {});
  const [, , path, size, mode, expected] = process.argv;
  if (mode === 'write' && !expected) throw new Error('Missing file version. Read it again.');
  save(path, Number(size), mode === 'write' ? undefined : mode, expected);
} catch (error) {
  const { errno, message } = /** @type {NodeJS.ErrnoException} */ (error);
  const reason = errno && errno < 0 ? getSystemErrorMessage(errno) : message;
  console.error(reason.charAt(0).toUpperCase() + reason.slice(1));
  process.exitCode = 1;
}
