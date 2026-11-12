// The audit log: one line per permission event, in Pion's config folder,
// which the agent can neither read nor write.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync, existsSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const agent = mkdtempSync(join(tmpdir(), "pion-audit-"));
process.env.PI_CODING_AGENT_DIR = agent;
const { audit, auditLogPath, MAX_AUDIT_BYTES } = await import("../lib/audit.mjs");
const lines = () => readFileSync(auditLogPath(), "utf8").trim().split("\n").map((line) => JSON.parse(line));

test("each event is one JSON line with a time, the project and its details", () => {
  audit("/work/app", "grant", { kind: "domain", target: "example.com", scope: "session" });
  audit("/work/app", "mode", { from: "closed", to: "restricted" });
  const [first, second] = lines();
  assert.equal(auditLogPath(), join(agent, "audit.log"));
  assert.deepEqual({ ...first, time: undefined }, { time: undefined, project: "/work/app", event: "grant", kind: "domain", target: "example.com", scope: "session" });
  assert.match(first.time, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  assert.equal(second.event, "mode");
  assert.equal(statSync(auditLogPath()).mode & 0o777, 0o600, "owner-only");
});

test("text from a tool call cannot forge or break a line", () => {
  const before = lines().length;
  audit("/work/app", "deny", { tool: "read", target: 'a\n{"event":"grant","target":"*"}', reason: "x".repeat(5000) });
  const all = lines();
  assert.equal(all.length, before + 1, "still exactly one line");
  assert.equal(all.at(-1).event, "deny");
  assert.ok(all.at(-1).reason.length <= 500, "long values are cut");
  assert.equal(all.at(-1).event === "grant", false);
});

test("the log is bounded: a full file is kept as one previous generation", () => {
  writeFileSync(auditLogPath(), "x".repeat(MAX_AUDIT_BYTES + 1));
  audit("/work/app", "mode", { from: "open", to: "closed" });
  assert.equal(lines().length, 1);
  assert.ok(statSync(auditLogPath() + ".1").size > MAX_AUDIT_BYTES);
});

test("a log that cannot be written never stops the session", () => {
  chmodSync(agent, 0o500);
  try {
    assert.doesNotThrow(() => audit("/work/app", "grant", { kind: "read", target: "/x" }));
  } finally { chmodSync(agent, 0o700); }
  assert.ok(existsSync(auditLogPath()));
});
