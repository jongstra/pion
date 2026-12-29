// The one decision about a file tool call: allow, deny, ask about a secret,
// or ask for a grant. Checks run in a fixed order; the first obstacle wins.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tempFolder } from "./home-fixture.mjs";
import { join } from "node:path";

process.env.PI_CODING_AGENT_DIR = tempFolder("pion-agent-");
const { authorizeFile } = await import("../lib/authorize.mjs");
const { secretKey } = await import("../lib/exceptions.mjs");
const { reviewAccess } = await import("../lib/permission-overview.mjs");
const { effectivePolicy } = await import("../lib/policy.mjs");

const cwd = realpathSync(tempFolder("pion-authz-"));
mkdirSync(join(cwd, ".git"));
/** @returns {{domains: string[], readPaths: string[], writePaths: string[], secretPaths: string[]}} */
const session = () => ({ domains: [], readPaths: [], writePaths: [], secretPaths: [] });
/** @param {string} tool @param {string} path @param {ReturnType<typeof session>} [allowances] @param {"prompt"|"block"} [guardMode] */
const decide = (tool, path, allowances = session(), guardMode = "prompt") =>
  /** @type {{verdict: string, path?: string, reason?: string, key?: string, kind?: string}} */ (
    authorizeFile(tool, path, cwd, { ...effectivePolicy(cwd), guardMode }, allowances));

test("a synchronous review resolves grants once and still checks each path", () => {
  const base = session();
  let calls = 0;
  const grants = { ...base, get writePaths() { calls++; return base.writePaths; } };
  const check = reviewAccess(cwd, grants);
  assert.equal(check(join(cwd, ".env")), false);
  assert.equal(calls, 0);
  for (let i = 0; i < 250; i++) assert.ok(check(join(cwd, "f" + i)));
  const link = join(cwd, "alias");
  symlinkSync(join(cwd, ".env"), link);
  assert.equal(check(link), false);
  assert.equal(check(join(cwd, ".env.local")), false);
  assert.equal(calls, 1);
  assert.ok(reviewAccess(cwd, grants)(join(cwd, "f0")));
  assert.equal(calls, 2);
});

test("ordinary project files are allowed and come back as the checked path", () => {
  const result = decide("read", "src/../src/app.ts");
  assert.equal(result.verdict, "allow");
  assert.equal(result.path, join(cwd, "src/app.ts"));
  assert.equal(decide("write", "src/app.ts").verdict, "allow");
  assert.equal(decide("grep", ".").verdict, "allow");
});

test("refusals come in a fixed order: config, git, deny list", () => {
  const config = decide("write", ".pi/policy.json");
  assert.equal(config.verdict, "deny");
  assert.match(config.reason ?? "", /Pion configuration or policy directory/);
  const git = decide("edit", ".git/hooks/pre-commit");
  assert.equal(git.verdict, "deny");
  assert.match(git.reason ?? "", /git hooks/);
  for (const [tool, path] of [["read", ".env"], ["write", ".env.local"], ["read", "~/.ssh/id_ed25519"], ["write", "certs/server.pem"], ["write", "~/.zshrc"]]) {
    const denied = decide(tool, path);
    assert.equal(denied.verdict, "deny", `${tool} ${path}`);
    assert.match(denied.reason ?? "", /explicitly denied by policy/);
  }
  assert.equal(decide("read", ".pi/policy.json").verdict, "allow", "reading policy is fine");
});

test("an ask-first file asks about the secret before anything else, per tool", () => {
  const allowances = session();
  const first = decide("read", "certs/server.pem", allowances);
  assert.equal(first.verdict, "ask-secret");
  allowances.secretPaths.push(first.key ?? "");
  assert.equal(decide("read", "certs/server.pem", allowances).verdict, "allow");
  assert.equal(decide("read", "certs/./server.pem", allowances).verdict, "allow");
  assert.equal(decide("read", "certs/Server.pem", allowances).verdict, "ask-secret", "case can distinguish two files");
  assert.equal(decide("grep", "certs/server.pem", allowances).verdict, "deny", "a read grant cannot enable search");
});

test("search skips protected paths even through an alias or with an old session grant", () => {
  const file = join(cwd, "skip.pem");
  writeFileSync(file, "");
  symlinkSync(file, join(cwd, "public-name"));
  for (const tool of ["grep", "find", "ls"]) {
    const allowances = session();
    allowances.secretPaths.push(secretKey(tool, file));
    for (const path of [file, "public-name", "~/.m2/settings.xml"]) {
      const result = decide(tool, path, allowances);
      assert.equal(result.verdict, "deny");
      assert.match(result.reason ?? "", /search.*protected/i);
    }
  }
});

test("after the secret question comes the grant question, for files outside granted folders", () => {
  const allowances = session();
  const first = decide("read", "~/.m2/settings.xml", allowances);
  assert.equal(first.verdict, "ask-secret");
  allowances.secretPaths.push(first.key ?? "");
  const second = decide("read", "~/.m2/settings.xml", allowances);
  assert.equal(second.verdict, "ask-grant");
  assert.equal(second.kind, "read");
  allowances.readPaths.push(second.path ?? "");
  assert.equal(decide("read", "~/.m2/settings.xml", allowances).verdict, "allow");
});

test("guard mode block turns the secret question into a refusal; deny lists are unaffected", () => {
  const blocked = decide("read", "certs/server.pem", session(), "block");
  assert.equal(blocked.verdict, "deny");
  assert.match(blocked.reason ?? "", /never prompted/);
  assert.equal(decide("read", "src/app.ts", session(), "block").verdict, "allow");
});

test("paths outside the granted folders ask for a grant of the right kind", () => {
  const read = decide("read", "/etc/hosts");
  assert.deepEqual([read.verdict, read.kind], ["ask-grant", "read"]);
  const write = decide("write", "~/Documents/report.txt");
  assert.deepEqual([write.verdict, write.kind], ["ask-grant", "write"]);
  const allowances = session();
  allowances.writePaths.push(write.path ?? "");
  assert.equal(decide("write", "~/Documents/report.txt", allowances).verdict, "allow");
  assert.equal(decide("read", "~/Documents/report.txt", allowances).verdict, "allow", "a write grant covers reading");
});

test("a symlink is judged by its target as well as its name", () => {
  writeFileSync(join(cwd, ".env"), "SECRET=fake\n");
  mkdirSync(join(cwd, "linked"));
  symlinkSync(join(cwd, ".env"), join(cwd, "linked/settings.txt"));
  assert.equal(decide("read", "linked/settings.txt").verdict, "deny");
});

test("a deny rule follows its current target on every decision, including after a question", () => {
  const link = join(cwd, "denied-folder");
  for (const dir of ["one", "two"]) mkdirSync(join(cwd, dir));
  symlinkSync("one", link);
  const allowances = session(), policy = effectivePolicy(cwd);
  policy.filesystem.denyRead.push(link);
  const read = (/** @type {string} */ name) => authorizeFile("read", name, cwd, policy, allowances);
  assert.equal(read("one/file").verdict, "deny");
  const first = read("two/test.pem");
  assert.equal(first.verdict, "ask-secret");
  allowances.secretPaths.push(first.key);
  unlinkSync(link);
  symlinkSync("two", link);
  assert.equal(read("two/test.pem").verdict, "deny");
  assert.equal(read("one/file").verdict, "allow");
  assert.equal(read("denied-folder/file").verdict, "deny");
});

// A rule the user wrote to keep a folder unread must hold for every file
// tool: an edit reads the file it changes.
test("a read deny also refuses edit and write", () => {
  const policy = effectivePolicy(cwd);
  policy.filesystem.denyRead.push("private");
  for (const tool of ["read", "ls", "edit", "write"]) {
    const result = /** @type {{verdict: string, reason?: string}} */ (
      authorizeFile(tool, "private/notes.txt", cwd, policy, session()));
    assert.equal(result.verdict, "deny", tool);
    assert.match(result.reason ?? "", /explicitly denied by policy/);
  }
  assert.equal(decide("write", "private/notes.txt").verdict, "allow", "without the rule it is an ordinary project file");
});
