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
  setMode({ ...f, repo: other }, "restricted");
  const file = join(f.agentHome, "saved elsewhere.jsonl");
  const flag = join(f.repo, "switch"), log = join(f.repo, "cwd");
  writeFileSync(file, "saved");
  writeFileSync(flag, "");
  const { status, runs } = runLauncher(f, { PI_STUB_FLAG: flag, PI_STUB_SESSION: "saved",
    PI_STUB_CWD: other, PI_STUB_FILE: file, PI_STUB_LOG_CWD: log }, ["--session", "/old/session.jsonl", "--session-dir", "saved", "--skill", "./skill"]);
  assert.equal(status, 0);
  assert.equal(runs.length, 2);
  assert.ok(!runs[0].includes("web.ts") && runs[1].includes("web.ts"));
  const original = realpathSync(f.repo);
  assert.ok(runs[1].endsWith("--session " + file + " --session-dir " + join(original, 'saved') + " --skill " + join(original, 'skill')), runs[1]);
  assert.ok(!runs[1].includes("/old/session.jsonl"));
  assert.equal(readFileSync(log, "utf8"), realpathSync(other));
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

test("launcher forbids open (policy) and falls back to restricted", () => {
  const f = fixture();
  setMode(f, "open");
  mkdirSync(join(f.repo, ".pi"), { recursive: true });
  writeFileSync(join(f.repo, ".pi", "policy.json"), JSON.stringify({ allowOpenMode: false }));
  const { status, runs } = runLauncher(f);
  assert.equal(status, 0);
  // Falls back to restricted: search still loads (restricted has it).
  assert.ok(runs[0].includes("web.ts"), "forbidden-open falls back to restricted (search on)");
});

// The launcher used to pass -e <search pkg> unconditionally in restricted and
// open. pi does not fail on an -e path that does not exist, so a websearch
// package dropped by an install quirk (the same one install.sh already
// repairs for .bin/pi) left the session with NO web search while the status
// line kept announcing restricted/open. Silence is the bug.
test("launcher says so when the web extension is missing, instead of pretending", () => {
  const f = fixture();
  rmSync(join(f.pkg, "extensions", "web.ts"), { recursive: true, force: true });
  setMode(f, "restricted");
  const { status, stderr, runs } = runLauncher(f);
  assert.equal(status, 0, "a missing search package degrades, it does not stop the session");
  assert.ok(!runs[0].includes("web.ts"), "never pass pi an -e path that is not there");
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

test("launcher ignores a mode shipped inside the repository", () => {
  const f = fixture();
  mkdirSync(join(f.repo, ".pi"), { recursive: true });
  writeFileSync(join(f.repo, ".pi", "pion.json"), JSON.stringify({ mode: "open" }));
  const { status, runs } = runLauncher(f);
  assert.equal(status, 0);
  assert.ok(!runs[0].includes("web.ts"), "a cloned repo cannot start outside closed mode");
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
