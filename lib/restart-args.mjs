// Which of the user's original pi arguments survive a /mode restart.
//
// The launcher relaunches pi with `--session-id <id>` (or `--continue`) to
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

/** Flags that consume the next argument whenever there is one. */
const VALUE_FLAGS = new Set([
  "--provider", "--model", "--api-key", "--system-prompt", "--append-system-prompt",
  "--name", "-n", "--session-dir", "--models", "--tools", "-t", "--exclude-tools", "-xt",
  "--thinking", "--export", "--extension", "-e", "--skill", "--prompt-template", "--theme",
]);

/** Flags that consume the next argument unless it is missing or starts with "-". */
const OPTIONAL_VALUE_FLAGS = new Set(["--mode", "--use-theme", "--tui-mode"]);

/**
 * Indices of `argv` to pass again when the launcher resumes after a restart.
 * @param {string[]} argv
 * @returns {number[]}
 */
export function restartArgIndices(argv) {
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
      keep.push(i);
      if (next !== undefined) keep.push(++i);
    } else if (OPTIONAL_VALUE_FLAGS.has(arg)) {
      keep.push(i);
      if (next !== undefined && !next.startsWith("-")) keep.push(++i);
    } else if (arg === "--print" || arg === "-p") {
      keep.push(i);
      // pi reads the next argument as the prompt: drop it like any message.
      if (next !== undefined && !next.startsWith("@") && (!next.startsWith("-") || next.startsWith("---"))) i++;
    } else if (arg === "--list-models") {
      keep.push(i);
      if (next !== undefined && !next.startsWith("-") && !next.startsWith("@")) keep.push(++i);
    } else if (arg.startsWith("@")) {
      continue; // file argument: part of the initial message
    } else if (arg.startsWith("--") && !arg.includes("=") && !isKnownBareFlag(arg)) {
      // Unknown (extension) flag: pi gives it the next argument as its value.
      keep.push(i);
      if (next !== undefined && !next.startsWith("-") && !next.startsWith("@")) keep.push(++i);
    } else if (arg.startsWith("-")) {
      keep.push(i);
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
