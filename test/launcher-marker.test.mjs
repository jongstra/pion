// End-to-end tests for the launcher's private restart channel.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, markerPath, runLauncher, setMode } from "./launcher-fixture.mjs";

test("launcher resumes an unsaved session via --session-id", () => {
  const f = fixture();
  const flag = join(f.repo, "stub-writes-marker");
  writeFileSync(flag, "");
  const { status, runs } = runLauncher(f, { PI_STUB_FLAG: flag, PI_STUB_SESSION: "sid-1.2_3" });
  assert.equal(status, 0);
  assert.equal(runs.length, 2, "pi must be relaunched exactly once");
  assert.match(runs[1], /--session-id sid-1\.2_3/);
  assert.ok(!existsSync(markerPath(f)), "marker must be consumed");
});

test("launcher leaves a live concurrent launcher's marker alone", () => {
  const f = fixture();
  const marker = markerPath(f);
  // Owned by a live pid that is not the launcher: this test process.
  writeFileSync(marker, `sid-999\n${process.pid}\n`);
  const { status, runs } = runLauncher(f);
  assert.equal(status, 0);
  assert.equal(runs.length, 1, "no relaunch off a foreign marker");
  assert.ok(!runs[0].includes("--session"), "foreign session id must not be resumed");
  assert.equal(readFileSync(marker, "utf8"), `sid-999\n${process.pid}\n`, "marker left intact");
});

test("a dead launcher's marker arriving during this run cannot resume a foreign chat", () => {
  const f = fixture();
  const flag = join(f.repo, "stub-writes-marker");
  writeFileSync(flag, "");
  const { status, runs } = runLauncher(f, { PI_STUB_FLAG: flag, PI_STUB_OWNER: String(spawnSync("true").pid) });
  assert.equal(status, 0);
  assert.equal(runs.length, 1);
  assert.match(readFileSync(markerPath(f), "utf8"), /foreign-session/);
});

test("restart uses the active project and the exact saved transcript, including an explicit path", () => {
  const f = fixture();
  const other = join(f.repo, "other");
  mkdirSync(other);
  mkdirSync(f.agentHome);
  const file = join(f.agentHome, "saved elsewhere.jsonl");
  const flag = join(f.repo, "switch"), log = join(f.repo, "cwd");
  writeFileSync(file, JSON.stringify({ type: "session", id: "saved" }) + "\n");
  writeFileSync(flag, "");
  const { status, runs } = runLauncher(f, { PI_STUB_FLAG: flag, PI_STUB_SESSION: "saved",
    PI_STUB_CWD: other, PI_STUB_FILE: file, PI_STUB_LOG_CWD: log }, ["--name", "First chat", "--session", "/old/session.jsonl", "--session-dir", "saved", "--skill", "./skill"]);
  assert.equal(status, 0);
  assert.equal(runs.length, 2);
  const original = realpathSync(f.repo);
  assert.ok(runs[1].endsWith("--session " + file + " --session-dir " + join(original, 'saved') + " --skill " + join(original, 'skill')), runs[1]);
  assert.ok(!runs[1].includes("/old/session.jsonl"));
  assert.ok(!runs[1].includes("First chat"));
  assert.equal(readFileSync(log, "utf8"), realpathSync(other));
});

test("the launcher checks the saved chat ID again after the child exits", () => {
  const f = fixture();
  const file = join(f.repo, "saved.jsonl"), flag = join(f.repo, "switch");
  writeFileSync(flag, "");
  const replacement = JSON.stringify({ type: "session", id: "bravo" }) + "\n";
  writeFileSync(file, replacement);
  const result = runLauncher(f, { PI_STUB_FLAG: flag, PI_STUB_SESSION: "alpha", PI_STUB_FILE: file });
  assert.equal(result.status, 1);
  assert.equal(result.runs.length, 1);
  assert.match(result.stderr, /could not resume/);
  assert.equal(readFileSync(file, "utf8"), replacement);
});

test("the launcher checks the saved Sensitive setting again after the child exits", () => {
  for (const lock of ['1', 'strict', undefined]) {
    const expected = lock === 'strict' ? 0 : 1;
    const f = fixture();
    const file = join(f.repo, 'saved.jsonl'), flag = join(f.repo, 'switch');
    writeFileSync(flag, '');
    const saved = [{ type: 'session', id: 'alpha' }, { type: 'custom', customType: 'pion-sensitive', data: true },
      { type: 'custom', customType: 'pion-sensitive-strict', data: true }].map(e => JSON.stringify(e)).join('\n') + '\n';
    writeFileSync(file, saved);
    const result = runLauncher(f, { PI_STUB_FLAG: flag, PI_STUB_SESSION: 'alpha', PI_STUB_FILE: file,
      ...(lock && { PI_STUB_SENSITIVE: lock }) });
    assert.equal(result.status, expected, result.stderr);
    assert.equal(result.runs.length, expected ? 1 : 2);
    assert.equal(readFileSync(file, 'utf8'), saved);
  }
});

test("restart distinguishes a pending file from a missing transcript or an occupied destination", () => {
  for (const [pending, exists, expected] of [[true, false, 0], [false, false, 1], [true, true, 1]]) {
    const f = fixture();
    const file = join(f.repo, "new chat.jsonl"), flag = join(f.repo, "switch"), env = join(f.repo, "env");
    if (exists) writeFileSync(file, "other chat");
    writeFileSync(flag, "");
    const result = runLauncher(f, { PI_STUB_FLAG: flag, PI_STUB_SESSION: "chat", PI_STUB_FILE: file,
      PI_STUB_PENDING: pending ? "1" : "0", PI_STUB_NAME: "Current", PI_STUB_ENV: env }, ["-n", "Original", "--session", file]);
    assert.equal(result.status, expected, result.stderr);
    if (expected) {
      assert.equal(result.runs.length, 1);
      assert.match(result.stderr, /could not resume/);
    } else {
      assert.ok(result.runs[1].endsWith("--session " + file), result.runs[1]);
      assert.equal(JSON.parse(readFileSync(env, "utf8")).PION_PENDING_NAME, "Current");
    }
    assert.equal(existsSync(file), exists, "the launcher never creates the transcript itself");
  }
});

test("a fresh restart drops the old title, destination and inherited pending name", () => {
  const f = fixture();
  const flag = join(f.repo, "switch"), env = join(f.repo, "env");
  writeFileSync(flag, "");
  const result = runLauncher(f, { PI_STUB_FLAG: flag, PI_STUB_SESSION: "chat", PI_STUB_FRESH: "1",
    PI_STUB_ENV: env, PION_PENDING_NAME: "stale" }, ["-n", "Original", "--session", "other.jsonl"]);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.runs[1], /Original|--session|other\.jsonl/);
  assert.equal(JSON.parse(readFileSync(env, "utf8")).PION_PENDING_NAME, undefined);
});

test("launcher refuses a corrupt restart instead of opening the most recent chat", () => {
  const f = fixture();
  const flag = join(f.repo, "stub-writes-marker");
  writeFileSync(flag, "");
  const { status, runs, stderr } = runLauncher(f, { PI_STUB_FLAG: flag, PI_STUB_SESSION: "bad!id" });
  assert.equal(status, 1);
  assert.equal(runs.length, 1);
  assert.match(stderr, /could not resume/);
});

test("launcher says so when the web extension is missing, instead of pretending", () => {
  const f = fixture();
  rmSync(join(f.pkg, "extensions", "web.ts"), { recursive: true, force: true });
  setMode(f, "restricted");
  const { status, stderr } = runLauncher(f);
  assert.equal(status, 0, "a missing search package degrades, it does not stop the session");
  assert.match(stderr, /web search/i, "the user must be told web search is unavailable");
  assert.match(stderr, /install\.sh|npm install/i, "and told how to repair it");
});

// `pion -r` (or -c, --session, --fork) followed by /mode used to relaunch with
// BOTH the user's selector and the launcher's --session-id, and pi exited with
// "--session-id cannot be combined with --resume". An initial prompt would also
// have been replayed into the resumed conversation.
test("launcher drops session selectors and the initial prompt when resuming", () => {
  const f = fixture();
  const flag = join(f.repo, "stub-writes-marker");
  writeFileSync(flag, "");
  const args = ["-r", "--model", "my model", "--session-dir", "/tmp/s d", "fix the bug", "@notes.md", "--fork", "abc"];
  const { status, runs } = runLauncher(f, { PI_STUB_FLAG: flag, PI_STUB_SESSION: "sid-42" }, args);
  assert.equal(status, 0);
  assert.equal(runs.length, 2, "pi must be relaunched exactly once");
  assert.match(runs[0], /-r --model my model/, "first launch gets the arguments untouched");
  const resumed = runs[1];
  assert.match(resumed, /--session-id sid-42 --model my model --session-dir \/tmp\/s d$/);
  for (const gone of [" -r", "fix the bug", "@notes.md", "--fork", "abc"]) {
    assert.ok(!resumed.includes(gone), `${gone} must not be passed on resume`);
  }
});

test("launcher ignores a restart marker shipped inside the repository", () => {
  const f = fixture();
  mkdirSync(join(f.repo, ".pi"), { recursive: true });
  writeFileSync(join(f.repo, ".pi", "pion-restart"), "sid-evil\n\n");
  const { status, runs } = runLauncher(f);
  assert.equal(status, 0);
  assert.equal(runs.length, 1, "no relaunch off a repository file");
  assert.ok(!runs[0].includes("sid-evil"));
});
