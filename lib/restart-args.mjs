import { statSync } from 'node:fs';
import { resolve } from 'node:path';

// Which of the user's original pi arguments survive a /mode restart.
//
// The launcher relaunches pi with the saved file or session id to
// resume the live session. Re-passing the user's own session selectors next to
// it makes pi exit ("--session-id cannot be combined with --resume"), and
// re-passing initial messages / @file arguments would send the kickoff prompt
// into the resumed conversation a second time. --name is a one-time rename,
// too: the live title may have changed. Everything else (model, tools,
// --session-dir, extension flags, …) is kept.
//
// This mirrors the pinned pi's parseArgs (dist/cli/args.js) so that a flag's
// VALUE is never mistaken for a message; test/restart-args.test.mjs checks the
// result against the real parser to catch drift on a pin bump.

/** Session options dropped on restart: flag → whether it takes a value. */
const SESSION_FLAGS = new Map([
  ["--continue", false], ["-c", false],
  ["--resume", false], ["-r", false],
  ["--session", true], ["--session-id", true], ["--fork", true],
  ["--name", true], ["-n", true],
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
  "--models", "--tools", "-t", "--exclude-tools", "-xt",
  "--thinking", "--export", ...PATH_FLAGS,
]);

/** Flags that consume the next argument unless it is missing or starts with "-". */
const OPTIONAL_VALUE_FLAGS = new Set(["--mode", "--use-theme", "--tui-mode"]);

/** A bare duration is in seconds. Stay within Node's timer range.
 * @param {string | undefined} raw */
function duration(raw) {
  const match = /^(\d+)([smh]?)$/.exec(raw ?? '');
  const ms = match && Number(match[1]) * (match[2] === 'h' ? 3600000 : match[2] === 'm' ? 60000 : 1000);
  if (!ms || ms > 2147483647) throw new Error('--max-duration needs a positive whole duration such as 90s, 5m or 1h (up to 2147483 seconds).');
  return ms;
}

/** Take out Pion's options before the first launch. A Pi option can take
 * even "--review" as its value, and everything after -- belongs to Pi.
 * @param {string[]} argv */
export function launchOptions(argv) {
  const args = [], exclusions = [];
  let review = false, strictSecrets = false, onlyProvider, listModels = false;
  /** @type {'daily'|'sensitive'|undefined} */
  let preset;
  let maxRequests, durationMs;
  /** @type {Map<string, string | undefined>} */
  const flags = new Map();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') { args.push(...argv.slice(i)); break; }
    // At an option boundary only. Pi also accepts flag-shaped names, model
    // IDs and literal messages after --.
    if (arg === '--no-sandbox' || arg.startsWith('--no-sandbox=')) throw new Error('Pion requires sandboxing.');
    if (arg === '--approve' || arg === '-a') {
      throw new Error([
        "--approve is not available. Pion never loads a repository's own pi files",
        '       (.pi/ settings, system prompt, skills, prompt templates; .agents/skills).',
        '       Your own skills go in ~/.agents/skills; skills for everyone go in Pion\'s skills folder.',
      ].join('\n'));
    }
    if (arg === '--max-requests') {
      if (maxRequests) throw new Error('Use --max-requests only once.');
      const value = argv[++i];
      maxRequests = Number(value);
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(maxRequests) || maxRequests < 1) {
        throw new Error('--max-requests needs a positive whole number.');
      }
      continue;
    }
    if (arg === '--max-duration') {
      if (durationMs) throw new Error('Use --max-duration only once.');
      durationMs = duration(argv[++i]);
      continue;
    }
    if (arg === '-xt' || arg === '--exclude-tools') {
      const value = argv[++i];
      if (!value || value.startsWith('-')) throw new Error('--exclude-tools requires a comma-separated tool list.');
      exclusions.push(...value.split(',').map(s => s.trim()).filter(Boolean));
      continue;
    }
    if (arg === '--daily' || arg === '--sensitive') {
      if (preset) throw new Error('Choose a single preset, --daily or --sensitive.');
      preset = arg === '--daily' ? 'daily' : 'sensitive';
      continue;
    }
    if (arg === '--review') { review = true; continue; }
    if (arg === '--strict-secrets') { strictSecrets = true; continue; }
    if (arg === '--only-provider') {
      if (onlyProvider) throw new Error('Use --only-provider only once.');
      onlyProvider = argv[++i];
      if (!onlyProvider?.trim() || onlyProvider.startsWith('-')) throw new Error('--only-provider requires a name from models.json.');
      continue;
    }
    if (/^--(?:daily|sensitive|review|strict-secrets|only-provider|max-duration|max-requests)=/.test(arg)) throw new Error(`Use ${arg.split('=')[0]} without an equals sign.`);
    if (arg === '--list-models') listModels = true;
    args.push(arg);
    if (VALUE_FLAGS.has(arg) || SESSION_FLAGS.get(arg) || (OPTIONAL_VALUE_FLAGS.has(arg) && argv[i + 1] && !argv[i + 1].startsWith('-'))) {
      flags.set(arg, argv[i + 1]);
      if (i + 1 < argv.length) args.push(argv[++i]);
    } else if (arg.startsWith('-')) flags.set(arg, undefined);
  }
  if (maxRequests || durationMs) {
    const mode = flags.get('--mode');
    // In a terminal --mode text alone still starts Pi's interactive UI.
    const print = flags.has('-p') || flags.has('--print') || mode === 'json';
    if (!print || mode === 'rpc' || listModels || flags.has('--export')) {
      throw new Error('--max-requests and --max-duration are for print mode. Use -p or --mode json.');
    }
  }
  if (review && ['--tools', '-t', '--no-tools', '-nt', '--no-builtin-tools', '-nbt'].some(flag => flags.has(flag))) {
    throw new Error('--review already selects read, grep, find and ls. Use --exclude-tools to narrow this set.');
  }
  if (onlyProvider) {
    if (flags.has('--provider') && flags.get('--provider') !== onlyProvider) throw new Error('--provider conflicts with --only-provider.');
    if (flags.has('--models') || (flags.has('--model') && !flags.get('--model')?.trim())) {
      throw new Error('Use --only-provider with one exact --model ID.');
    }
  }
  return { args, exclusions, preset, review, strictSecrets, onlyProvider, listModels, model: flags.get('--model'), maxRequests, durationMs };
}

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
