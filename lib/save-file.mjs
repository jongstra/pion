// Run only as a child of runSandboxed. No project imports, shell hooks or
// content in argv. Receive the whole proposal before touching the directory.
import { accessSync, closeSync, constants, fchmodSync, fchownSync, fstatSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, dirname } from 'node:path';
import { getSystemErrorMessage } from 'node:util';

/** @param {string} path @param {number} size */
function save(path, size) {
  const input = readFileSync(0);
  if (input.length !== size) throw new Error('Incomplete file contents. Try again.');
  const folder = dirname(path), name = basename(path);
  mkdirSync(folder, { recursive: true });
  // Pin the parent for creation, verification, replacement and cleanup.
  process.chdir(folder);
  const target = () => lstatSync(name, { bigint: true, throwIfNoEntry: false });
  const old = target();
  if (old) {
    if (old.isDirectory()) throw new Error('Is a directory');
    if (!old.isFile()) throw new Error('Only regular files can be replaced');
    if (old.nlink !== 1n) throw new Error('Cannot replace a file with multiple hard links');
    // A writable directory alone would let rename replace a read-only file.
    accessSync(name, constants.W_OK);
  }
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
    if (staged.dev !== ready.dev || staged.ino !== ready.ino || staged.ctimeNs !== ready.ctimeNs) {
      throw new Error('Staged file changed during save. Try again.');
    }
    const now = target();
    if (old?.dev !== now?.dev || old?.ino !== now?.ino || old?.ctimeNs !== now?.ctimeNs) {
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
  save(process.argv[2], Number(process.argv[3]));
} catch (error) {
  const { errno, message } = /** @type {NodeJS.ErrnoException} */ (error);
  const reason = errno && errno < 0 ? getSystemErrorMessage(errno) : message;
  console.error(reason.charAt(0).toUpperCase() + reason.slice(1));
  process.exitCode = 1;
}
