// One writer per Pion state directory. A project can change its mode,
// grants and folder list together. Ordinary policy reads never take a lock.
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const held = new Set();
const pause = new Int32Array(new SharedArrayBuffer(4));

// Only a confirmed dead owner can be retired. A paused or slow writer
// keeps its lock. Two contenders can only unlink the exact marker they saw.
/** @param {string} lock */
function retireOwner(lock) {
  try {
    const [name, extra] = readdirSync(lock);
    const pid = name && /^\.pion-(\d+)-[a-zA-Z0-9]+$/.exec(name)?.[1];
    if (!pid || extra) return;
    try { process.kill(Number(pid), 0); }
    catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ESRCH') unlinkSync(join(lock, name));
    }
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error;
  }
}

/** Synchronous updates only. Nested changes in the same project share
 * the outer lock. Never hold it while waiting for a user or a tool.
 * @template T @param {string} file @param {() => T} change @returns {T} */
export function withProfileLock(file, change) {
  const dir = dirname(file);
  if (held.has(dir)) return change();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = join(dir, '.pion-state.lock');
  const pending = mkdtempSync(join(dir, `.pion-${process.pid}-`));
  const marker = join(pending, basename(pending));
  try {
    writeFileSync(marker, '', { flag: 'wx' });
    // POSIX rename can replace an empty directory only. Publish the
    // nonempty lock in one step, with no gap before its owner is known.
    const until = performance.now() + 500;
    for (;;) {
      try { renameSync(pending, lock); break; }
      catch (error) {
        const code = /** @type {NodeJS.ErrnoException} */ (error).code;
        if (code !== 'ENOTEMPTY' && code !== 'EEXIST') throw error;
        if (performance.now() >= until) throw new Error('Pion: another session is updating settings. Please retry.');
        retireOwner(lock);
        Atomics.wait(pause, 0, 0, 5);
      }
    }
    held.add(dir);
    try { return change(); }
    finally { held.delete(dir); renameSync(lock, pending); }
  } finally {
    try { unlinkSync(marker); } catch { /* Marker creation failed. */ }
    rmdirSync(pending);
  }
}
