import { realpathSync, lstatSync } from 'node:fs';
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

export function agentDirectory() {
  return resolve(process.env.PI_CODING_AGENT_DIR || process.env.PION_AGENT_DIR || `${homedir()}/.pion/agent`);
}
