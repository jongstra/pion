// Where a test may put a fake home folder. Commands may write in /tmp, and on
// Linux /tmp is also the default temp folder: a fake home placed there is
// writable, unlike a real one, so "not writable by default" cannot be shown.
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';

/** Whether a folder lies inside one of the sandbox's temp write folders. @param {string} dir */
export function inTempWriteFolder(dir) {
  const real = realpathSync(dir) + '/';
  return ['/tmp/', '/private/tmp/'].some(root => real.startsWith(root));
}

/** A temp folder outside the write folders: the default one where that
 * qualifies (macOS), else /var/tmp (Linux). Falls back to the default; a
 * caller that depends on it checks with inTempWriteFolder. */
export function tempOutsideWriteFolders() {
  return [tmpdir(), '/var/tmp'].find(dir => existsSync(dir) && !inTempWriteFolder(dir)) ?? tmpdir();
}
