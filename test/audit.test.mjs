// The audit log: one line per permission event, in Pion's config folder,
// which the agent can neither read nor write.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync, existsSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const agent = mkdtempSync(join(tmpdir(), "pion-audit-"));
process.env.PI_CODING_AGENT_DIR = agent;
const { audit, auditLogPath, refusalLogPath, flushRepeats, MAX_AUDIT_BYTES, MAX_VALUE_BYTES } = await import("../lib/audit.mjs");
const read = (/** @type {string} */ file) => existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
const lines = () => read(auditLogPath());
const refusals = () => read(refusalLogPath());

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
  const before = refusals().length, decisions = lines().length;
  audit("/work/app", "deny", { tool: "read", target: 'a\n{"event":"grant","target":"*"}', reason: "x".repeat(5000) });
  const all = refusals();
  assert.equal(all.length, before + 1, "still exactly one line");
  assert.equal(all.at(-1).event, "deny");
  assert.ok(all.at(-1).reason.length <= MAX_VALUE_BYTES, "long values are cut");
  assert.equal(lines().length, decisions, "a refusal is no line in the log of decisions");
});

// The agent chooses what it is refused. Refusals therefore have a file of their
// own: however many there are, they cannot push out what the user decided.
test("refusals cannot push grants, revocations and mode switches out of the log", () => {
  audit("/work/app", "grant", { kind: "write", target: "/CANARY_GRANT", scope: "global" });
  audit("/work/app", "revoke", { kind: "read", target: "/CANARY_REVOKE", scope: "project" });
  audit("/work/app", "mode", { from: "closed", to: "CANARY_MODE" });
  audit("/work/app", "secret", { kind: "secret", tool: "read", target: "/CANARY_SECRET" });
  audit("/work/app", "declined", { kind: "domain", target: "CANARY_DECLINED" });
  // Each one different, and as long as a line can be made: control characters take six bytes each in JSON.
  for (let i = 0; i < 12000; i++) audit("/work/app", "deny", { tool: "read", target: `~/.ssh/${i}${"\u0001".repeat(600)}`, reason: `${i}${"\u0001".repeat(600)}` });
  const kept = readFileSync(auditLogPath(), "utf8");
  for (const canary of ["CANARY_GRANT", "CANARY_REVOKE", "CANARY_MODE", "CANARY_SECRET", "CANARY_DECLINED"]) assert.ok(kept.includes(canary), canary);
  assert.equal(lines().some((line) => line.event === "deny"), false);
  // The refusals themselves are bounded: this file and one earlier one.
  assert.ok(statSync(refusalLogPath() + ".1").size > 0, "the flood did fill a file");
  assert.ok(statSync(refusalLogPath()).size <= MAX_AUDIT_BYTES + 4096);
  assert.ok(statSync(refusalLogPath() + ".1").size <= MAX_AUDIT_BYTES + 4096);
});

test("a line is bounded in bytes, whatever the characters", () => {
  for (const filler of ["\u0001", "\u00e9", "\u6f22", "\ud83d\ude00", "\ud83d", '"', "\\", "a"]) {
    audit(`/work/${filler.repeat(5000)}`, "deny", { tool: filler.repeat(5000), target: filler.repeat(5000), reason: filler.repeat(5000), kind: filler.repeat(5000) });
    const line = readFileSync(refusalLogPath(), "utf8").trimEnd().split("\n").at(-1) ?? "";
    assert.ok(Buffer.byteLength(line) <= 2048, `${JSON.stringify(filler)}: ${Buffer.byteLength(line)} bytes`);
    assert.equal(JSON.parse(line).event, "deny");
  }
});

test("the same refusal again and again is one line, with a count", () => {
  const before = refusals().length;
  for (let i = 0; i < 500; i++) audit("/work/app", "deny", { tool: "bash", reason: "REPEATED_REFUSAL" });
  audit("/work/app", "deny", { tool: "bash", reason: "ANOTHER_REFUSAL" });
  assert.deepEqual(refusals().slice(before).map((line) => line.reason), ["REPEATED_REFUSAL", "ANOTHER_REFUSAL"]);
  flushRepeats();
  const summary = refusals().slice(before + 2);
  assert.deepEqual(summary.map(({ reason, repeated }) => ({ reason, repeated })), [{ reason: "REPEATED_REFUSAL", repeated: 499 }]);
  // Counted once: a second flush has nothing to add, and the next one is a line again.
  flushRepeats();
  audit("/work/app", "deny", { tool: "bash", reason: "REPEATED_REFUSAL" });
  assert.equal(refusals().length, before + 4);
  // A decision is never collapsed.
  const decisions = lines().length;
  for (let i = 0; i < 3; i++) audit("/work/app", "grant", { kind: "read", target: "/same", scope: "session" });
  assert.equal(lines().length, decisions + 3);
});

test("the log never holds what is not a short value: no objects, no long text", () => {
  audit("/work/app", "deny", /** @type {any} */ ({ tool: "bash", reason: "r", command: undefined, target: { toString: () => "OBJECT_TEXT" } }));
  const last = refusals().at(-1);
  assert.deepEqual(Object.keys(last).sort(), ["event", "project", "reason", "target", "time", "tool"]);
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

// A command meets most refusals while it runs, at the proxy: a host it never
// named on its command line. Those are tries too.
test("a host refused at the proxy is logged, asked or not, and the same host once", async () => {
  const { decideHost, sandboxState } = await import("../lib/sandbox-state.mjs");
  const before = { ask: sandboxState.ask, wildcard: sandboxState.wildcard, cwd: sandboxState.cwd };
  try {
    sandboxState.cwd = "/work/proxy";
    // Closed mode, or nobody to ask: the session's answer is a refusal.
    sandboxState.ask = async () => ({ allow: false, reason: "blocked by closed mode" });
    const start = refusals().length;
    assert.deepEqual(await decideHost("exfil.example"), { allow: false, reason: "blocked by closed mode" });
    for (let i = 0; i < 50; i++) await decideHost("exfil.example");
    // No session to ask, and an address that is never asked about.
    sandboxState.ask = undefined;
    assert.notEqual(await decideHost("other.example"), true);
    assert.notEqual(await decideHost("169.254.169.254"), true);
    const added = refusals().slice(start);
    assert.deepEqual(added.map(({ project, event, tool, target }) => ({ project, event, tool, target })), ["exfil.example", "other.example", "169.254.169.254"]
      .map((target) => ({ project: "/work/proxy", event: "deny", tool: "network", target })));
    assert.match(added[0].reason, /closed mode/);
    // An allowed host leaves no line.
    sandboxState.ask = async () => true;
    assert.equal(await decideHost("fine.example"), true);
    assert.equal(refusals().length, start + 3);
  } finally { Object.assign(sandboxState, before); }
});

test("a web request that is refused is logged with its host, never with its address line", async () => {
  const { refusedWebHost } = await import("../lib/web.mjs");
  const { fetchText } = await import("../lib/web.mjs");
  const request = /** @type {typeof fetch} */ (async () => new Response("", { status: 302, headers: { location: "http://10.0.0.5/next?SECRET_IN_REDIRECT" } }));
  const resolve = async (/** @type {string} */ host) => host === "pub.example" ? ["93.184.216.34"] : [];
  /** @type {[string, {allowed: string[], denied: string[]}, string][]} */
  const cases = [
    ["http://denied.example/path?q=SECRET_IN_QUERY#frag", { allowed: ["*"], denied: ["denied.example"] }, "denied.example"],
    ["http://not-listed.example/SECRET_IN_PATH", { allowed: ["github.com"], denied: [] }, "not-listed.example"],
    ["http://user:SECRET_PASSWORD@pub.example/", { allowed: ["*"], denied: [] }, "pub.example"],
    ["http://169.254.169.254/latest/meta-data/SECRET", { allowed: ["*"], denied: [] }, "169.254.169.254"],
    ["http://127.0.0.1:8080/SECRET", { allowed: ["*"], denied: [] }, "127.0.0.1"],
    ["http://nowhere.example/SECRET", { allowed: ["*"], denied: [] }, "nowhere.example"],
    ["http://pub.example/start?SECRET", { allowed: ["*"], denied: [] }, "10.0.0.5"],
    ["file:///etc/SECRET", { allowed: ["*"], denied: [] }, ""],
    ["not a url SECRET", { allowed: ["*"], denied: [] }, ""],
  ];
  for (const [url, policy, host] of cases) {
    const error = await fetchText(url, policy, undefined, request, resolve).then(() => undefined, (/** @type {unknown} */ thrown) => thrown);
    assert.ok(error, url);
    assert.equal(refusedWebHost(error), host, url);
    assert.doesNotMatch(String(refusedWebHost(error)), /SECRET/);
  }
  // A failure that is no refusal of Pion's (the server said no) is not one.
  const failed = await fetchText("http://pub.example/", { allowed: ["*"], denied: [] }, undefined, /** @type {typeof fetch} */ (async () => new Response("", { status: 500 })), resolve).catch((/** @type {unknown} */ thrown) => thrown);
  assert.equal(refusedWebHost(failed), undefined);
});

test("the web tools log what they refuse: the mode, and a host without its path", async () => {
  const root = join(import.meta.dirname, "..");
  const { discoverAndLoadExtensions } = await import("../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js");
  const { sandboxState } = await import("../lib/sandbox-state.mjs");
  const { applyMode } = await import("../lib/mode.mjs");
  const cwd = mkdtempSync(join(tmpdir(), "pion-audit-web-"));
  const loaded = await discoverAndLoadExtensions([join(root, "extensions/web.ts")], cwd, agent);
  assert.deepEqual(loaded.errors, []);
  const tool = (/** @type {string} */ name) => /** @type {any} */ (loaded.extensions[0].tools.get(name)).definition;
  const ctx = /** @type {any} */ ({ cwd, hasUI: false, ui: { notify() {} } });
  const before = { ready: sandboxState.ready, grant: sandboxState.grant };
  sandboxState.ready = true; sandboxState.grant = undefined;
  try {
    const start = refusals().length;
    await assert.rejects(() => tool("web_search").execute("1", { query: "SECRET_QUERY" }, undefined, undefined, ctx), /closed mode/);
    await assert.rejects(() => tool("web_fetch").execute("2", { url: "http://example.com/SECRET_PATH" }, undefined, undefined, ctx), /only in open mode/);
    applyMode(cwd, "open");
    await assert.rejects(() => tool("web_fetch").execute("3", { url: "http://127.0.0.1:9/SECRET_PATH?SECRET_QUERY" }, undefined, undefined, ctx), /local or private/);
    await assert.rejects(() => tool("web_fetch").execute("4", { url: "http://169.254.169.254/SECRET_PATH" }, undefined, undefined, ctx), /metadata/);
    const added = refusals().slice(start);
    assert.deepEqual(added.map(({ tool: name, target }) => [name, target]), [["web_search", undefined], ["web_fetch", undefined], ["web_fetch", "127.0.0.1"], ["web_fetch", "169.254.169.254"]]);
    assert.doesNotMatch(JSON.stringify(added), /SECRET/);
    assert.ok(added.every((line) => line.project === cwd && line.event === "deny" && line.reason.startsWith("Pion:")));
  } finally { Object.assign(sandboxState, before); }
});
