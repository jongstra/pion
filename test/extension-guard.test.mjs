// @ts-nocheck: drives pi's untyped internals (loaded extensions, editor state,
// provider wrappers). The value is in the runtime assertions against the pinned
// pi, not in static types.
//
// The secret guard and the read guard in the real pi loader (see extension-fixture.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cwd, agentDir, ext } from "./extension-fixture.mjs";

// The secret guard is the highest-consequence code in Pion and only its pure
// helper (lib/guard.mjs) was covered. These drive the extension's real
// tool_call handler — the part that decides which tools are gated, digs the
// path out of the tool input, and chooses block vs prompt.
/** Invoke the guard's tool_call handlers and return the first verdict. */
async function fireToolCall(toolName, input, ui = undefined) {
  const handlers = ext("guard.ts").handlers.get("tool_call") ?? [];
  for (const h of handlers) {
    const res = await h({ type: "tool_call", toolCallId: "t", toolName, input }, { cwd, ui, hasUI: !!ui });
    if (res) return res;
  }
  return undefined;
}

test("guard: gates every path-taking tool, not just read/edit/write", async () => {
  for (const tool of ["read", "edit", "write", "grep", "find", "ls"]) {
    const res = await fireToolCall(tool, { path: "~/.ssh/id_rsa" });
    assert.equal(res?.block, true, `${tool} must not reach a secret path unguarded`);
  }
});

test("guard: review keeps inspection tools gated and refuses all other model tools", async () => {
  const before = process.env.PION_REVIEW;
  process.env.PION_REVIEW = '1';
  try {
    for (const name of ['read', 'ls', 'find', 'grep']) {
      assert.equal(await fireToolCall(name, { path: "src" }), undefined);
      assert.equal((await fireToolCall(name, { path: ".env" }))?.block, true);
    }
    for (const name of ['edit', 'write', 'bash', 'web_search', 'web_fetch', 'subagent', 'unknown']) {
      const result = await fireToolCall(name, { path: "src" });
      assert.equal(result?.block, true);
      assert.match(result.reason, /--review/);
    }
  } finally {
    if (before === undefined) delete process.env.PION_REVIEW;
    else process.env.PION_REVIEW = before;
  }
});

test("guard: finds the path under file_path as well as path", async () => {
  // pi's coding-agent tools use `path`; its harness/beta tools use `file_path`.
  // Reading only one key would let the other walk straight past the guard.
  assert.equal((await fireToolCall("write", { file_path: "~/.aws/credentials" }))?.block, true);
  assert.equal((await fireToolCall("read", { file_path: ".env" }))?.block, true);
});

test("guard: leaves ordinary paths and ungated tools alone", async () => {
  assert.equal(await fireToolCall("read", { path: "src/index.ts" }), undefined);
  assert.equal(await fireToolCall("ls", {}), undefined, "no explicit path, nothing to check");
  // bash is the OS sandbox's job, never the path guard's.
  assert.equal(await fireToolCall("bash", { path: "~/.ssh/id_rsa" }), undefined);
});

test("guard: fails closed when there is no UI to ask", async () => {
  const res = await fireToolCall("read", { path: "~/.npmrc" });
  assert.equal(res?.block, true);
  assert.match(res.reason, /access is refused/, "a UI-less mode must refuse, never silently allow");
  assert.match(res.reason, /redacted input/);
});

test("only tool results share the output budget, fresh on the next turn", async () => {
  const handlers = ext("read-guard.ts").handlers;
  const [guard] = handlers.get("message_end");
  const ctx = { getContextUsage: () => ({ tokens: 20000, contextWindow: 32768 }), ui: { notify() {} } };
  const read = { role: "toolResult", toolName: "read", content: [{ type: "text", text: "x".repeat(14000) }] };
  const failed = { role: "toolResult", toolName: "bash", isError: true, content: [{ type: "text", text: "x".repeat(35000) }] };
  for (const role of ["assistant", "user", "system", "custom"]) {
    assert.equal(await guard({ message: { role, content: failed.content } }, ctx), undefined);
  }
  // Both share one snapshot of the turn's usage. Each fits alone.
  const finish = message => guard({ message }, ctx);
  assert.equal(await finish(read), undefined);
  assert.match((await finish(read)).message.content[0].text, /output trimmed/);
  const [start] = handlers.get("turn_start");
  await start({}, ctx);
  const { message } = await finish(failed);
  assert.equal(message.isError, true);
  assert.match(message.content[0].text, /tool failed, output trimmed/);
  assert.equal((await finish(read)).message.content[0].text, "[text omitted]");
  await start({}, ctx);
  assert.equal(await finish(read), undefined);
});

test("guard: a session allowance covers one tool only, never a second one", async () => {
  const asked = [];
  const ui = { confirm: async (t) => (asked.push(t), true) };
  // The file is outside the granted folders, so after the secret question the
  // guard asks for a grant. Stand in for the sandbox extension, which owns
  // that dialog (and must not be started here: it would initialize the OS sandbox).
  const { sandboxState } = await import("../lib/sandbox-state.mjs");
  const before = { ready: sandboxState.ready, grant: sandboxState.grant };
  const grants = [];
  sandboxState.ready = true;
  sandboxState.grant = async (kind, target) => {
    grants.push(`${kind} ${target}`);
    sandboxState.allowances[kind === "write" ? "writePaths" : "readPaths"].push(target);
    return undefined;
  };
  try {
    for (const tool of ["grep", "find", "ls"]) {
      const result = await fireToolCall(tool, { path: "~/.m2/settings.xml", pattern: "*" }, ui);
      assert.equal(result?.block, true);
      assert.match(result.reason, /search.*protected/i);
    }
    assert.deepEqual(asked, []);
    assert.deepEqual(grants, []);
    assert.deepEqual(sandboxState.allowances.secretPaths ?? [], []);
    assert.equal(await fireToolCall("read", { path: "~/.m2/settings.xml" }, ui), undefined, "user allowed the read");
    assert.equal(await fireToolCall("read", { path: "~/.m2/settings.xml" }, ui), undefined, "still allowed");
    assert.equal(asked.length, 1, "an allowance is remembered, not re-prompted");
    assert.equal(grants.length, 1, "the secret question is followed by one grant question");
    assert.equal((await fireToolCall("grep", { pattern: "password", path: "~/.m2/settings.xml" }, ui))?.block, true);
    assert.equal(asked.length, 1, "an explicit read does not change what search can see");
    // Package settings decide where the next install fetches its code: no
    // allowance makes them writable, and nothing is asked.
    assert.equal((await fireToolCall("write", { path: "~/.m2/settings.xml" }, ui))?.block, true, "a read allowance never allows a write");
    assert.equal(asked.length, 1, "a write to package settings is refused without a question");
  } finally {
    Object.assign(sandboxState, before);
    Object.assign(sandboxState.allowances, { readPaths: [], writePaths: [], secretPaths: [] });
  }
});

test("guard rechecks a stricter secret policy after a confirmation", async () => {
  const policy = join(agentDir, "policy.json");
  const ui = { confirm: async () => { writeFileSync(policy, '{"secretGuard":"block"}'); return true; } };
  const { sandboxState } = await import("../lib/sandbox-state.mjs");
  try {
    const result = await fireToolCall("read", { path: "cert.pem" }, ui);
    assert.match(result?.reason, /blocked by policy/);
  } finally {
    rmSync(policy, { force: true });
    sandboxState.allowances.secretPaths = [];
  }
});

test("guard: a refused prompt blocks and is not remembered as an allowance", async () => {
  let asked = 0;
  const ui = { confirm: async () => (asked++, false) };
  assert.equal((await fireToolCall("read", { path: "~/.pion-test/secrets.pem" }, ui))?.block, true);
  assert.equal((await fireToolCall("read", { path: "~/.pion-test/secrets.pem" }, ui))?.block, true);
  assert.equal(asked, 2, "a refusal must be asked again, not cached as denial-forever");
});
