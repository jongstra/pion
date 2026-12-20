import { statSync } from 'node:fs';
import { resolve } from 'node:path';

// Which of the user's original pi arguments survive a /mode restart.
//
// The launcher relaunches pi with the saved file or session id to
// resume the live session. Re-passing the user's own session selectors next to
// it makes pi exit ("--session-id cannot be combined with --resume"), and
// re-passing initial messages / @file arguments would send the kickoff prompt
// into the resumed conversation a second time. Everything else (model, tools,
// --session-dir, extension flags, …) is kept.
//
// This mirrors the pinned pi's parseArgs (dist/cli/args.js) so that a flag's
// VALUE is never mistaken for a message; test/restart-args.test.mjs checks the
// result against the real parser to catch drift on a pin bump.

/** Session selectors dropped on restart: flag → whether it takes a value. */
const SESSION_FLAGS = new Map([
  ["--continue", false], ["-c", false],
  ["--resume", false], ["-r", false],
  ["--session", true], ["--session-id", true], ["--fork", true],
]);

const PATH_FLAGS = new Set(["--agent-dir", "--session-dir", "--extension", "-e", "--skill", "--prompt-template", "--theme"]);

/** Bind relative resources to the original project after a cross-project resume.
 * Leave package sources, URLs and home paths for pi to handle.
 * @param {string} value @param {string} cwd */
export const startupPath = (value, cwd) => /^(?:~|[a-z]+:|\/)/i.test(value) ? value : resolve(cwd, value);

/** @param {string} flag @param {string} value @param {string} cwd */
function restartValue(flag, value, cwd) {
  if (PATH_FLAGS.has(flag)) return startupPath(value, cwd);
  if (flag === '--system-prompt' || flag === '--append-system-prompt') {
    // pi takes these as literal text unless they name a file.
    const file = resolve(cwd, value);
    try { if (statSync(file).isFile()) return file; } catch { /* literal */ }
  }
  return value;
}

/** Flags that consume the next argument whenever there is one. */
const VALUE_FLAGS = new Set([
  "--provider", "--model", "--api-key", "--system-prompt", "--append-system-prompt",
  "--name", "-n", "--models", "--tools", "-t", "--exclude-tools", "-xt",
  "--thinking", "--export", ...PATH_FLAGS,
]);

/** Flags that consume the next argument unless it is missing or starts with "-". */
const OPTIONAL_VALUE_FLAGS = new Set(["--mode", "--use-theme", "--tui-mode"]);

/**
 * Options of `argv` to pass again when the launcher resumes after a restart.
 * @param {string[]} argv
 * @param {string} [originalCwd] when the launcher changes directory
 * @returns {string[]}
 */
export function restartArgs(argv, originalCwd) {
  const keep = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--") break; // everything after is positional: messages / @files
    if (SESSION_FLAGS.has(arg)) {
      if (SESSION_FLAGS.get(arg) && next !== undefined) i++;
      continue;
    }
    if (VALUE_FLAGS.has(arg)) {
      keep.push(arg);
      if (next !== undefined) {
        keep.push(originalCwd ? restartValue(arg, next, originalCwd) : next);
        i++;
      }
    } else if (OPTIONAL_VALUE_FLAGS.has(arg)) {
      keep.push(arg);
      if (next !== undefined && !next.startsWith("-")) keep.push(argv[++i]);
    } else if (arg === "--print" || arg === "-p") {
      keep.push(arg);
      // pi reads the next argument as the prompt: drop it like any message.
      if (next !== undefined && !next.startsWith("@") && (!next.startsWith("-") || next.startsWith("---"))) i++;
    } else if (arg === "--list-models") {
      keep.push(arg);
      if (next !== undefined && !next.startsWith("-") && !next.startsWith("@")) keep.push(argv[++i]);
    } else if (arg.startsWith("@")) {
      continue; // file argument: part of the initial message
    } else if (arg.startsWith("--") && !arg.includes("=") && !isKnownBareFlag(arg)) {
      // Unknown (extension) flag: pi gives it the next argument as its value.
      keep.push(arg);
      if (next !== undefined && !next.startsWith("-") && !next.startsWith("@")) keep.push(argv[++i]);
    } else if (arg.startsWith("-")) {
      keep.push(arg);
    }
    // else: a positional message — dropped.
  }
  return keep;
}

const BARE_FLAGS = new Set([
  "--help", "--version", "--no-session", "--no-tools", "--no-builtin-tools", "--no-extensions",
  "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files", "--verbose",
  "--approve", "--no-approve", "--offline", "--no-mcp",
]);
/** @param {string} arg */
function isKnownBareFlag(arg) {
  return BARE_FLAGS.has(arg);
}
