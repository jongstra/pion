// restartArgs must agree with the pinned pi parser: on resume, every
// option the user passed survives unchanged, while session selectors, names and the
// initial prompt (messages + @files) are gone. Comparing against the real
// parseArgs catches a pi bump that adds or changes a value-taking flag.
import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { launchOptions, restartArgs } from "../lib/restart-args.mjs";
import { freshChat } from "../lib/startup-input.mjs";

const CHECKOUT = join(dirname(fileURLToPath(import.meta.url)), "..");
const { parseArgs } = await import(
  pathToFileURL(join(CHECKOUT, "node_modules/@earendil-works/pi-coding-agent/dist/cli/args.js")).href
);

const SESSION_KEYS = ["continue", "resume", "session", "sessionId", "fork", "name"];

test('only new chats accept input ahead of the editor', () => {
  for (const args of [[], ['--daily'], ['--sensitive', '--review'], ['--mode', 'text', '--no-session']]) {
    assert.equal(freshChat(launchOptions(args).args), true);
  }
  for (const args of [['--resume'], ['-r'], ['-c'], ['--session', 'file'], ['--mode', 'rpc'], ['--mode', 'json'],
    ['-p'], ['--version'], ['--list-models'], ['--mode', 'text', 'message'], ['--', 'text'], ['@file']]) {
    assert.equal(freshChat(launchOptions(args).args), false);
  }
});

test('presets keep Pi output modes, option values and literal prompts distinct', () => {
  for (const preset of ['daily', 'sensitive']) {
    const option = '--' + preset;
    const args = ['--name', option, '--mode', 'json', '--', option];
    assert.equal(launchOptions(args).preset, undefined);
    const result = launchOptions([option, ...args]);
    assert.deepEqual(result.args, args);
    assert.equal(result.preset, preset);
    assert.throws(() => launchOptions([option, '--daily']), /single preset/);
    assert.throws(() => launchOptions([option + '=true']), /equals/);
  }
});

test('only literal or value arguments can spell a blocked option, including on restart', () => {
  for (const flag of ['--approve', '-a', '--no-sandbox', '--no-sandbox=false']) {
    const { args } = launchOptions(['--name', flag, '--', flag]);
    const parsed = parseArgs(args);
    assert.equal(parsed.name, flag);
    assert.deepEqual(parsed.messages, [flag]);
    assert.deepEqual(restartArgs(args), [], 'drop the initial name and its whole value');
    for (const prefix of [[], ['--name', flag], ['--use-theme'], ['-p'], ['--mode', 'text'], ['--no-approve']]) {
      assert.throws(() => launchOptions([...prefix, flag]), /requires sandboxing|--approve is not available/);
    }
  }
});

test('print limits respect Pi values and the prompt separator', () => {
  for (const [value, ms] of [['8', 8000], ['2s', 2000], ['15m', 900000], ['1h', 3600000]]) {
    const options = launchOptions(['--max-requests', '5', '--mode', 'json', '--max-duration', String(value), 'do it']);
    assert.equal(options.durationMs, ms);
    assert.equal(options.maxRequests, 5);
    assert.deepEqual(options.args, ['--mode', 'json', 'do it']);
  }
  const args = ['--name', '--max-duration', '--system-prompt', '--max-requests', '--', '--max-duration', '10m'];
  assert.deepEqual(launchOptions(args).args, args);
  for (const flag of ['--max-requests', '--max-duration']) {
    for (const value of ['', '0', '-1', '1.2', '1e4', '99999999999999999999', '2h3m', '1s\n']) {
      assert.throws(() => launchOptions(['-p', flag, value]), /--max-/);
    }
    for (const args of [[], ['--mode', 'text'], ['--mode', 'rpc', '-p'], ['-p', flag, '1'], ['-p', '--list-models'], ['--name', '-p']]) {
      assert.throws(() => launchOptions([...args, flag, '1']), /--max-/);
    }
    assert.throws(() => launchOptions(['-p', flag]), /--max-/);
    assert.throws(() => launchOptions(['-p', flag + '=2']), /--max-/);
  }
});
/** @param {{ unknownFlags: Map<string, unknown> } & Record<string, unknown>} parsed */
function withoutPrompt(parsed) {
  /** @type {Record<string, unknown>} */
  const copy = { ...parsed, messages: [], fileArgs: [] };
  for (const key of SESSION_KEYS) delete copy[key];
  // A selector with no value left (`pion --session`) parses as an unknown
  // flag; dropping it on resume is intended.
  copy.unknownFlags = new Map([...parsed.unknownFlags].filter(([k]) => !["session", "session-id", "fork"].includes(k)));
  return copy;
}

const CASES = [
  [],
  ["-r"],
  ["-c", "hello"],
  ["--resume", "--model", "qwen", "explain this"],
  ["--session", "abc", "--thinking", "high"],
  ["--session-id", "abc-1", "--provider", "lmstudio", "--model", "-weird-id"],
  ["--fork", "/tmp/x.jsonl", "--name", "my session", "do it", "@a.md", "@b.ts"],
  ["-n", "old title", "--model", "m"],
  ["--model", "m", "--session-dir", "/tmp/s", "--no-session", "--verbose", "go"],
  ["-p", "summarize", "--mode", "json"],
  ["--print", "@file.md"],
  ["--mode", "-r"],
  ["--tui-mode", "fullscreen", "--use-theme", "dark", "msg"],
  ["--list-models", "qwen"],
  ["--my-ext-flag", "value", "message"],
  ["--my-ext-flag", "--approve", "-a", "-nc", "msg"],
  ["--no-mcp", "msg", "--offline", "more"],
  ["--my-ext=1", "msg"],
  ["-t", "read,bash", "-xt", "edit", "-e", "./x.ts", "--skill", "s", "msg"],
  ["--model", "m", "--", "-r", "@x"],
  ["--session"],
];

for (const argv of CASES) {
  test(`restart args: ${JSON.stringify(argv)}`, () => {
    const kept = restartArgs(argv);
    const after = parseArgs(kept);
    assert.deepEqual(withoutPrompt(after), withoutPrompt(parseArgs(argv)), "options must survive unchanged");
    assert.deepEqual(after.messages, [], "no initial message on resume");
    assert.deepEqual(after.fileArgs, [], "no @file on resume");
    for (const key of SESSION_KEYS) assert.equal(after[key], undefined, `${key} must be dropped`);
  });
}

test('cross-project restart preserves the origin of path options and leaves package references alone', () => {
  const values = ['--model', 'alpha', '-e', 'npm:extra', '--theme', '~/night', '--prompt-template', '/fixed'];
  assert.deepEqual(restartArgs(['--skill', './my skill', '--session-dir', 'out', ...values], '/original'),
    ['--skill', '/original/my skill', '--session-dir', '/original/out', ...values]);
  const prompt = ['--system-prompt', 'Explain your changes.'];
  assert.deepEqual(restartArgs(['--agent-dir', './profile', '--append-system-prompt', './README.md', ...prompt], CHECKOUT),
    ['--agent-dir', join(CHECKOUT, 'profile'), '--append-system-prompt', join(CHECKOUT, 'README.md'), ...prompt]);
});
