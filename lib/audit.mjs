import { appendFileSync, chmodSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { agentDirectory } from './paths.mjs';

// One line per permission event, so the user can see afterwards what was
// allowed and what was tried. Two files in Pion's config folder, which the
// agent can neither read nor write:
//   audit.log          what a person decided: grants, revocations, declined
//                      questions, secret-file allowances, mode switches
//   audit-refused.log  what Pion refused: the agent chooses how often that
//                      happens and with which names, so refusals have a file
//                      of their own and cannot push a decision out
// Both record paths and host names, never command text or file contents.
export const MAX_AUDIT_BYTES = 5 * 1024 * 1024;
/** The longest value in a line, in bytes as written. */
export const MAX_VALUE_BYTES = 300;
export const auditLogPath = () => join(agentDirectory(), 'audit.log');
export const refusalLogPath = () => join(agentDirectory(), 'audit-refused.log');

/** A value as it goes into a line: cut by the bytes it takes there. JSON
 * writes a control character as six bytes, so a count of characters would
 * allow lines ten times as long.
 * @param {unknown} value */
function short(value) {
  let text = String(value).slice(0, MAX_VALUE_BYTES);
  while (Buffer.byteLength(JSON.stringify(text)) > MAX_VALUE_BYTES + 2) text = text.slice(0, Math.floor(text.length * 0.8));
  return text;
}

/** @param {string} file @param {Record<string, unknown>} entry */
function append(file, entry) {
  try {
    // Bounded: a full log becomes the one previous generation.
    if (statSync(file).size > MAX_AUDIT_BYTES) renameSync(file, `${file}.1`);
  } catch { /* no log yet */ }
  // JSON escapes newlines, so text from a tool call cannot start a line of its own.
  appendFileSync(file, JSON.stringify(entry) + '\n', { mode: 0o600 });
  chmodSync(file, 0o600);
}

// A small view for /permissions. Keep only the same bounded fields that
// the log receives, indexed by the exact project, without reading history.
/** @typedef {{project: string, tool: string, target?: string, reason?: string}} Refusal */
/** @type {Refusal[]} */
const recent = [];
/** @param {string} project */
export function recentRefusals(project) {
  return recent.filter(item => item.project === project).slice(0, 3);
}

/** @param {string} project @param {Record<string, string>} entry */
function remember(project, { tool, target, reason }) {
  if (!tool) return;
  const old = recent.findIndex(item => item.project === project && item.tool === tool && item.target === target && item.reason === reason);
  if (old >= 0) recent.splice(old, 1);
  recent.unshift({ project, tool, target, reason });
  if (recent.length > 12) recent.pop();
}

// A refusal that comes again within the minute is counted, not written: a
// command that tries one host a thousand times is one line and a number.
const REPEAT_WINDOW_MS = 60_000;
const MAX_REMEMBERED = 200;
/** @type {Map<string, { entry: Record<string, string>, written: number, count: number }>} */
const repeats = new Map();

/** Write the counts that are still open, and forget them. Runs when Pion exits. */
export function flushRepeats() {
  for (const { entry, count } of repeats.values()) {
    if (!count) continue;
    try { append(refusalLogPath(), { time: new Date().toISOString(), ...entry, repeated: count }); } catch { /* best effort */ }
  }
  repeats.clear();
}
process.once('exit', flushRepeats);

/**
 * Append one event. Best effort: a log that cannot be written must never
 * stop or fail the session.
 * @param {string} project the project folder the session runs in
 * @param {'grant'|'revoke'|'deny'|'declined'|'secret'|'mode'} event
 * @param {Record<string, string | undefined>} [details] short values; each is cut to MAX_VALUE_BYTES
 */
export function audit(project, event, details = {}) {
  try {
    const entry = { project: short(project), event, ...Object.fromEntries(Object.entries(details)
      .filter(([, value]) => value !== undefined).map(([key, value]) => [short(key), short(value)])) };
    if (event !== 'deny') { append(auditLogPath(), { time: new Date().toISOString(), ...entry }); return; }
    remember(project, entry);
    const key = JSON.stringify(entry), now = Date.now(), seen = repeats.get(key);
    if (seen && now - seen.written < REPEAT_WINDOW_MS) { seen.count++; return; }
    if (repeats.size >= MAX_REMEMBERED) flushRepeats();
    append(refusalLogPath(), { time: new Date(now).toISOString(), ...entry, ...(seen?.count ? { repeated: seen.count } : {}) });
    repeats.set(key, { entry, written: now, count: 0 });
  } catch { /* best effort */ }
}
