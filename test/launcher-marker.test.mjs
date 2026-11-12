// End-to-end tests for bin/pion's restart-marker protocol, using a stub pi.
// The launcher must: consume only markers its own session wrote (ownership =
// line 2 pid), leave a live concurrent launcher's marker alone, clean up dead
// owners' leftovers, and never resume a mangled session id.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, markerPath, runLauncher, setMode } from "./launcher-fixture.mjs";

test("launcher resumes its own restart marker via --session-id", () => {
  const f = fixture();
  const flag = join(f.repo, "stub-writes-marker");
  writeFileSync(flag, "");
  const { status, runs } = runLauncher(f, { PI_STUB_FLAG: flag, PI_STUB_SESSION: "sid-123" });
  assert.equal(status, 0);
  assert.equal(runs.length, 2, "pi must be relaunched exactly once");
  assert.match(runs[1], /--session-id sid-123/);
  assert.ok(!existsSync(markerPath(f)), "marker must be consumed");
  // Seeded credential store must be owner-only regardless of umask, and so
  // must the config home itself (session transcripts live there).
  const mode = statSync(join(f.agentHome, "auth.json")).mode & 0o777;
  assert.equal(mode, 0o600, "auth.json must be chmod 600 after seeding");
  const dirMode = statSync(join(f.pkg, "agent-home")).mode & 0o777;
  assert.equal(dirMode, 0o700, "agent dir must be chmod 700");
  // Global agent instructions: pi loads <agentDir>/AGENTS.md into every
  // session's context, so the launcher must seed it with the org scaffold.
  assert.ok(
    existsSync(join(f.pkg, "agent-home", "AGENTS.md")),
    "AGENTS.md must be seeded into the agent dir",
  );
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

test("launcher cleans up a dead launcher's stale marker without resuming it", () => {
  const f = fixture();
  const dead = spawnSync("true").pid; // exited by the time spawnSync returns
  writeFileSync(markerPath(f), `sid-000\n${dead}\n`);
  const { status, runs } = runLauncher(f);
  assert.equal(status, 0);
  assert.equal(runs.length, 1, "a stale marker must not trigger a relaunch");
  assert.ok(!runs[0].includes("--session"));
  assert.ok(!existsSync(markerPath(f)), "stale marker cleaned up");
});

test("launcher falls back to --continue on a corrupt session id (never a mangled one)", () => {
  const f = fixture();
  const flag = join(f.repo, "stub-writes-marker");
  writeFileSync(flag, "");
  const { status, runs } = runLauncher(f, { PI_STUB_FLAG: flag, PI_STUB_SESSION: "bad!id" });
  assert.equal(status, 0);
  assert.equal(runs.length, 2);
  assert.match(runs[1], /--continue/);
  assert.ok(!runs[1].includes("--session"), "a mangled id must never be resumed");
});

test("launcher loads web search in restricted + open, never in closed", () => {
  for (const [mode, expectSearch] of [
    ["closed", false],
    ["restricted", true],
    ["open", true],
  ]) {
    const f = fixture();
    setMode(f, String(mode));
    const { status, runs } = runLauncher(f);
    assert.equal(status, 0, `${mode}: launcher exits cleanly`);
    const loaded = runs[0].includes("web.ts");
    assert.equal(loaded, expectSearch, `${mode}: search-loaded should be ${expectSearch}`);
  }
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
test("launcher says so when the websearch package is missing, instead of pretending", () => {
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
