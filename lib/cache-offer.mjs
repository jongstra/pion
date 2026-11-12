import { mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

// A shell command cannot ask for a permission while it runs. When its output
// shows that a cache folder refused a write, Pion offers the write grant for
// that one folder (extensions/sandbox.ts) and the agent runs the command again.

const REFUSED = /operation not permitted|permission denied|read-only file system/i;
// Words that say the refused path was a folder being created (C tools, Go,
// Rust, Node, and the frame above a Python error).
const CREATING_FOLDER = /mkdir|makedirs|director/i;

/** Where tools keep downloads and build output. @param {string} home @param {NodeJS.Platform} platform */
export function cacheRoots(home, platform) {
  return [join(home, '.cache'), ...(platform === 'darwin' ? [join(home, 'Library', 'Caches')] : [])];
}

/** @param {string} path @returns {'directory'|'file'|undefined} undefined when nothing is there */
function kindOnDisk(path) {
  try { return statSync(path).isDirectory() ? 'directory' : 'file'; } catch { return undefined; }
}

/**
 * The cache folder a command could not write to, read from its output: a path
 * under a cache root, on a line that reports a refusal or right beside one.
 * The offer is always the first folder below the root (`~/.cache/uv`), and
 * only when it is a folder for sure: the path goes deeper, the folder exists,
 * or the error says a folder could not be created. Never the root itself, and
 * never a file that sits directly in it: those are the files a shell loads
 * when it starts.
 * @param {string} output @param {string} home @param {NodeJS.Platform} platform
 * @param {(path: string) => 'directory'|'file'|undefined} [kindOf]
 * @returns {{folder: string, path: string} | undefined} the folder to offer, and the full path that failed
 */
export function blockedCacheWrite(output, home, platform, kindOf = kindOnDisk) {
  const lines = output.slice(-20000).split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (![lines[i - 1], lines[i], lines[i + 1]].some(line => line !== undefined && REFUSED.test(line))) continue;
    for (const root of cacheRoots(home, platform)) {
      for (const spelling of [root, '~' + root.slice(home.length)]) {
        const at = lines[i].indexOf(spelling + '/');
        if (at < 0) continue;
        const tail = (/^[^\s'"`:,;()<>]+/.exec(lines[i].slice(at + spelling.length + 1))?.[0] ?? '').replace(/\.$/, '');
        const name = tail.split('/')[0];
        if (!name || name === '.' || name === '..') continue;
        const folder = join(root, name);
        const kind = kindOf(folder);
        const isFolder = kind === 'directory' || kind === undefined &&
          (tail.includes('/') || CREATING_FOLDER.test(lines.slice(Math.max(0, i - 2), i + 1).join('\n')));
        if (isFolder) return { folder, path: join(root, tail) };
      }
    }
  }
}

/** The Linux sandbox opens only folders that exist, so a granted cache folder
 * is created there. macOS needs nothing: the tool creates the folder itself.
 * @param {string} folder @param {NodeJS.Platform} [platform] @returns {boolean} whether it was created */
export function prepareCacheFolder(folder, platform = process.platform) {
  if (platform !== 'linux' || kindOnDisk(folder)) return false;
  try { mkdirSync(folder, { recursive: true }); return true; } catch { return false; }
}
