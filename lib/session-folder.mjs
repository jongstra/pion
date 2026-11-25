import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readSettingsFile } from './paths.mjs';

// pi reads `sessionDir` from a project's .pi/settings.json before its own
// trust check. A clone could therefore move session transcripts (everything
// the model saw) into the repository, where the agent can read them, or into
// any folder the user can write. The launcher overrules it with the folder
// the user chose themselves, or pi's default one.

/** pi's own environment variable for the session folder. It outranks every
 * settings file; only pi's --session-dir flag outranks it. */
export const SESSION_DIR_ENV = 'PI_CODING_AGENT_SESSION_DIR';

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
