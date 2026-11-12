import { appendFileSync, chmodSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { agentDirectory } from './paths.mjs';

// One line per permission event (a grant, a refusal, a mode switch), so the
// user can see afterwards what was allowed and what was tried. The file sits
// in Pion's config folder, which the agent can neither read nor write. It
// records paths and host names, never command text or file contents.
export const MAX_AUDIT_BYTES = 5 * 1024 * 1024;
export const auditLogPath = () => join(agentDirectory(), 'audit.log');

/**
 * Append one event. Best effort: a log that cannot be written must never
 * stop or fail the session.
 * @param {string} project the project folder the session runs in
 * @param {'grant'|'revoke'|'deny'|'declined'|'secret'|'mode'} event
 * @param {Record<string, string | undefined>} [details] short values; each is cut to 500 characters
 */
export function audit(project, event, details = {}) {
  try {
    const file = auditLogPath();
    try {
      // Bounded: a full log becomes the one previous generation.
      if (statSync(file).size > MAX_AUDIT_BYTES) renameSync(file, `${file}.1`);
    } catch { /* no log yet */ }
    const short = Object.fromEntries(Object.entries(details)
      .filter(([, value]) => value !== undefined).map(([key, value]) => [key, String(value).slice(0, 500)]));
    // JSON escapes newlines, so text from a tool call cannot start a line of its own.
    appendFileSync(file, JSON.stringify({ time: new Date().toISOString(), project, event, ...short }) + '\n', { mode: 0o600 });
    chmodSync(file, 0o600);
  } catch { /* best effort */ }
}
