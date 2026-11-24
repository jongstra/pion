import { createHash } from 'node:crypto';
import { closeSync, constants, lstatSync, openSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, basename, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Match Pi's accepted input forms before resolving symlinks. @param {string} input @param {string} cwd */
export function normalizeToolPath(input, cwd) {
  let path = input.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, ' ');
  if (path.startsWith('@')) path = path.slice(1);
  path = path.replace(/^~(?=$|\/)/, homedir());
  if (path.startsWith('file://')) path = fileURLToPath(path);
  if (path.includes('\0')) throw new Error('Invalid file path');
  return resolve(cwd, path);
}

/** Resolve even a new file through its nearest existing parent. Fail on dangling links. @param {string} input @param {string} cwd */
export function resolveToolPath(input, cwd) {
  let path = normalizeToolPath(input, cwd);
  const tail = [];
  for (;;) {
    try { return resolve(realpathSync(path), ...tail); }
    catch (error) {
      const code = /** @type {NodeJS.ErrnoException} */ (error).code;
      if (code !== 'ENOENT') throw error;
      try {
        if (lstatSync(path).isSymbolicLink()) throw new Error('Dangling symlink path is not permitted');
      } catch (statError) {
        if (/** @type {NodeJS.ErrnoException} */ (statError).code !== 'ENOENT') throw statError;
      }
      const parent = dirname(path);
      if (parent === path) throw error;
      tail.unshift(basename(path));
      path = parent;
    }
  }
}

/** Resolve a policy pattern's concrete parent while preserving its * wildcards.
 * @param {string} pattern @param {string} cwd */
export function resolvePolicyPattern(pattern, cwd) {
  const path = normalizeToolPath(pattern, cwd);
  if (!path.includes('*')) return resolveToolPath(path, cwd);
  const boundary = path.lastIndexOf('/', path.indexOf('*'));
  return join(resolveToolPath(path.slice(0, boundary) || '/', cwd), path.slice(boundary + 1));
}

/** Where Pion keeps a project's mode and saved permissions: its own config
 * folder, never the repository. A clone can ship any file it likes, so nothing
 * inside the project may decide what the agent is allowed to do there. The
 * folder name is the project's name plus a hash of its real path.
 * @param {string} cwd @param {string} file @param {string} [agent] */
export function projectStatePath(cwd, file, agent = agentDirectory()) {
  let real = resolve(cwd);
  try { real = realpathSync(real); } catch { /* missing folder: key on the path as given */ }
  const name = basename(real).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 40) || 'root';
  const hash = createHash('sha256').update(real).digest('hex').slice(0, 16);
  return join(agent, 'projects', `${name}-${hash}`, file);
}

export function agentDirectory() {
  return resolve(process.env.PI_CODING_AGENT_DIR || process.env.PION_AGENT_DIR || `${homedir()}/.pion/agent`);
}

/** Open a file by its real path, and only there: no link is followed, at the
 * end or on the way. For the few files Pion opens outside the sandbox.
 * @param {string} path real and absolute @param {number} flags @param {NodeJS.Platform} [platform] @returns {number} */
export function openRealPath(path, flags, platform = process.platform) {
  // macOS: O_NOFOLLOW_ANY, which node does not name and which excludes O_NOFOLLOW. Linux: ask where the file really is.
  const fd = openSync(path, flags | (platform === 'darwin' ? 0x20000000 : constants.O_NOFOLLOW), 0o666);
  try {
    if (platform === 'linux' && readlinkSync(`/proc/self/fd/${fd}`) !== path) throw new Error(`'${path}' is no longer where it was approved. Try again.`);
    return fd;
  } catch (error) { closeSync(fd); throw error; }
}
