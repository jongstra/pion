// Shared by the guard and the sandbox writer. No paths or file contents.
/** @param {import('node:fs').BigIntStats | undefined} stat */
export function fileStamp(stat) {
  return stat ? [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].join(':') : 'absent';
}

export const writeConflict = () => new Error('File changed before write. Read it again.');

/** @param {import('node:fs').BigIntStats | undefined} stat @param {string} expected */
export function checkStamp(stat, expected) {
  if (fileStamp(stat) !== expected) throw writeConflict();
}
