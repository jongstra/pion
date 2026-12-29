import { closeSync, constants, existsSync, fstatSync, openSync, readSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { readSettingsFile } from './paths.mjs';

// pi reads `sessionDir` from a project's .pi/settings.json before its own
// trust check. A clone could therefore move session transcripts (everything
// the model saw) into the repository, where the agent can read them, or into
// any folder the user can write. The launcher overrules it with the folder
// the user chose themselves, or pi's default one.

/** pi's own environment variable for the session folder. It outranks every
 * settings file; only pi's --session-dir flag outranks it. */
export const SESSION_DIR_ENV = 'PI_CODING_AGENT_SESSION_DIR';

export const sensitiveMarker = 'pion-sensitive';
export const strictMarker = 'pion-sensitive-strict';

/** Both the open chat and the saved log use the last applicable marker.
 * A false marker explicitly leaves Sensitive. Other entries have no effect.
 * @param {{ type: string, customType?: string, data?: unknown }} entry
 * @returns {'1'|'strict'|false|undefined} */
export function sensitiveValue(entry) {
  if (entry?.type !== 'custom') return;
  if (entry.customType === sensitiveMarker) return entry.data === true && '1';
  if (entry.customType === strictMarker && entry.data === true) return 'strict';
}

/** A second terminal may change protection without changing the session ID.
 * Scan only on a mode change or marker write. Never open Pi's session manager
 * here: its loader can modify the file. Keep at most one unfinished record.
 * @param {number} fd @param {number} size @param {'1'|'strict'|false} expected */
function matchesProtection(fd, size, expected) {
  const buffer = Buffer.allocUnsafe(Math.min(size, 64 * 1024));
  const decoder = new StringDecoder('utf8');
  let pending = '', saved = /** @type {'1'|'strict'|false} */ (false);
  for (let offset = 0; offset < size;) {
    const n = readSync(fd, buffer, 0, Math.min(buffer.length, size - offset), offset);
    if (!n) return false;
    offset += n;
    const lines = decoder.write(buffer.subarray(0, n)).split('\n');
    lines[0] = pending + lines[0];
    pending = lines.pop() ?? '';
    for (const line of lines) {
      // Avoid parsing prompts, images and tool results. Escaped names
      // can encode any of the marker's characters as a Unicode escape.
      if (!line.includes(sensitiveMarker) && !line.includes('\\u')) continue;
      try { saved = sensitiveValue(JSON.parse(line)) ?? saved; } catch { /* Pi skips malformed records. */ }
    }
  }
  // Pi appends at EOF. A missing newline would join two records.
  return !pending && !decoder.end() && saved === expected && fstatSync(fd).size === size;
}

/** Match Pi's first parsed JSONL entry and 1 MiB header limit. Loading
 * the whole session here would also let Pi repair the wrong file.
 * @param {string} file @param {string} id @param {'1'|'strict'|false} [expected] */
export function matchesSession(file, id, expected) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || !id) return false;
    const bytes = Buffer.allocUnsafe(Math.min(stat.size, 1024 * 1024));
    let start = 0, offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, Math.min(4096, bytes.length - offset), null);
      if (!count) break;
      const end = offset + count;
      for (; offset < end; offset++) {
        if (bytes[offset] !== 10 && offset + 1 !== stat.size) continue;
        const line = bytes.toString('utf8', start, offset + 1);
        start = offset + 1;
        if (!line.trim()) continue;
        let entry;
        try { entry = JSON.parse(line); } catch { continue; }
        if (entry) return entry.type === 'session' && entry.id === id &&
          (expected === undefined || matchesProtection(fd, stat.size, expected));
      }
    }
  } catch { /* Missing, unreadable or no longer a transcript. */ }
  finally { if (fd !== undefined) closeSync(fd); }
  return false;
}

/** pi's default session folder for a project (its getDefaultSessionDir).
 * test/session-folder.test.mjs compares the two on every run.
 * @param {string} cwd @param {string} agentDir */
export function defaultSessionFolder(cwd, agentDir) {
  return join(resolve(agentDir), 'sessions', `--${resolve(cwd).replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`);
}

/** A pi settings file as pi reads it: a file that does not parse counts as empty.
 * One that Pion will not read (a pipe, a device: readSettingsFile) may still
 * say anything to pi, so it counts as naming a session folder.
 * @param {string} path @returns {Record<string, unknown>} */
function settings(path) {
  /** @type {string} */ let text;
  try { text = readSettingsFile(path); } catch { return existsSync(path) ? { sessionDir: undefined } : {}; }
  try {
    const value = JSON.parse(text.replace(/^﻿/, ''));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}

/**
 * The session folder to impose when the repository tries to choose one: the
 * user's own `sessionDir` from their global settings, else pi's default for
 * this project. Undefined when the repository does not set it, so nothing
 * changes for ordinary projects.
 * @param {string} cwd @param {string} agentDir
 * @returns {string | undefined}
 */
export function pinnedSessionFolder(cwd, agentDir) {
  if (!Object.hasOwn(settings(join(cwd, '.pi', 'settings.json')), 'sessionDir')) return undefined;
  const own = settings(join(agentDir, 'settings.json')).sessionDir;
  return typeof own === 'string' && own.trim() ? own : defaultSessionFolder(cwd, agentDir);
}
