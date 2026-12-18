// Where a test may put a fake home folder. Commands may write in /tmp, and on
// Linux /tmp is also the default temp folder: a fake home placed there is
// writable, unlike a real one, so "not writable by default" cannot be shown.
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';

/** A temporary folder removed after the test or suite that created it.
 * @param {string} prefix */
export function tempFolder(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Whether a folder lies inside one of the sandbox's temp write folders. @param {string} dir */
export function inTempWriteFolder(dir) {
  const real = realpathSync(dir) + '/';
  return ['/tmp/', '/private/tmp/'].some(root => real.startsWith(root));
}

/** Whether this process can make a folder in `dir`. Asked by doing it: inside
 * a sandbox the permission bits say yes where the sandbox says no. @param {string} dir */
function canWriteIn(dir) {
  try { rmSync(mkdtempSync(join(dir, '.probe-')), { recursive: true, force: true }); return true; } catch { return false; }
}

/** A temp folder outside the write folders: the default one where that
 * qualifies (macOS), else /var/tmp (Linux). Falls back to the default: inside
 * Pion a command writes in the project and /tmp only, so there is no such
 * folder. A test that depends on it skips with noClosedHome(). */
export function tempOutsideWriteFolders() {
  return [tmpdir(), '/var/tmp'].find(dir => existsSync(dir) && !inTempWriteFolder(dir) && canWriteIn(dir)) ?? tmpdir();
}

/** A release check runs everything: with PION_REQUIRE_OS_SANDBOX=1 no test
 * skips, so one that cannot run fails where it would have hidden. */
const mustRun = () => process.env.PION_REQUIRE_OS_SANDBOX === '1';

/** Why a test that needs a home folder the sandbox does not open cannot run
 * here, or false when it can. For `test(name, { skip: noClosedHome() }, …)`.
 * @returns {string | false} */
export function noClosedHome() {
  return !mustRun() && inTempWriteFolder(tempOutsideWriteFolders())
    && 'needs a home folder outside the folders a command may write; inside Pion there is none (a command writes in the project and /tmp only)';
}

/** Why a test that starts a local server cannot run here, or false when it
 * can. Inside Pion on macOS a command may not listen until the user grants
 * local ports. For `test(name, { skip: await noLocalServer() }, …)`.
 * @returns {Promise<string | false>} */
export function noLocalServer() {
  if (mustRun()) return Promise.resolve(false);
  return new Promise(resolve => {
    const server = createServer();
    server.once('error', () => resolve('cannot listen on 127.0.0.1 here; inside Pion on macOS, allow it with /sandbox-allow local'));
    server.listen(0, '127.0.0.1', () => server.close(() => resolve(false)));
  });
}
