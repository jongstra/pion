// @ts-nocheck: drives pi's untyped internals (loaded extensions, editor state,
// provider wrappers). The value is in the runtime assertions against the pinned
// pi, not in static types.
//
// The subagent tool and /subagents in the real pi loader (see extension-fixture.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PKG_ROOT, cwd, agentDir, discoverAndLoadExtensions, result, ext } from "./extension-fixture.mjs";

async function workerFixture(t, loaded = result) {
  const { sandboxState } = await import("../lib/sandbox-state.mjs");
  const ready = sandboxState.ready;
  t.after(() => { sandboxState.ready = ready; });
  sandboxState.ready = true;
  const provider = { timeoutMs: 10800000, maxRetries: 0, maxRetryDelayMs: 10000 };
  const retry = { provider, maxRetries: 2, baseDelayMs: 1 };
  t.mock.method(loaded.runtime, "getActiveTools", () => ["read", "bash"]);
  const registered = ["read", "bash"].map(name => ({ name }));
  t.mock.method(loaded.runtime, "getAllTools", () => registered);
  t.mock.method(loaded.runtime, "getSettings", () => ({ retry }));
  const usage = t.mock.method(loaded.runtime, "appendUsage", () => {});
  const tool = loaded.extensions.find(e => e.path.endsWith("subagent.ts")).tools.get("subagent").definition;
  const calls = ["read", "bash"].map(name => ({ type: "toolCall", name, id: name, arguments: {} }));
  const file = "x".repeat(14000), requests = [], replies = [];
  const ctx = {
    cwd, model: { contextWindow: 32768, maxTokens: 250000 }, tools: calls,
    sessionManager: { buildSessionProjection: () => ({ messages: [] }) },
    getContextUsage: () => ({ tokens: 1000, contextWindow: 200000 }), ui: { notify() {} },
    modelRegistry: { streamSimple(_model, { messages }, options) {
      requests.push({ messages: messages.slice(), options });
      return { result: () => ({ role: "assistant", content: [], usage: { totalTokens: 10000 }, ...replies.shift(), timestamp: Date.now() }) };
    } },
    async executeTool(toolName) {
      return { result: { content: [{ type: "text", text: file }] }, isError: toolName === "bash" };
    },
  };
  const run = (signal, tasks, mode) => tool.execute("outer", tasks ? { tasks, mode } : { tasks: ["Check both"], mode: "work" }, signal, undefined, ctx);
  return { calls, ctx, file, provider, registered, replies, requests, retry, run, tool, usage };
}

const says = text => ({ stopReason: "stop", content: [{ type: "text", text }] });

const reportNote = /This is your last reply\. Do not call tools\. Report what you found/;

test("subagent: budget pending reads in the worker, inherit request settings and report failures", async t => {
  const { calls, file, provider, replies, requests, run, usage } = await workerFixture(t);
  replies.push(
    { stopReason: "toolUse", content: calls, usage: { totalTokens: 16000 } },
    { stopReason: "length" },
  );
  const failed = await run();
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /limit/i);
  assert.match(failed.content[0].text, /partial changes/);
  assert.equal(usage.mock.callCount(), 2);
  for (const [key, value] of Object.entries(provider)) assert.equal(requests[0].options[key], value);
  const reads = requests[1].messages.slice(-2).map(m => m.content[0].text);
  assert.equal(reads[0].length, file.length);
  assert.match(reads[1], /tool failed, output trimmed/);
  assert.equal(requests[1].messages.at(-1).isError, true);
  await assert.rejects(run(AbortSignal.abort()), { name: "AbortError" });
  assert.equal(requests.length, 2);
  replies.push({ stopReason: "error" });
  assert.match((await run()).content[0].text, /Model stopped \(error\)\..*partial changes/);
});

test("subagent: run every command and share repeated output only within one turn", async t => {
  const { calls, ctx, file, replies, requests, run } = await workerFixture(t);
  const execute = t.mock.method(ctx, "executeTool", async () =>
    ({ result: { content: [{ type: "text", text: file }] }, isError: false }));
  replies.push(
    { stopReason: "toolUse", content: [calls[1], { ...calls[1], id: "again" }] },
    { stopReason: "toolUse", content: [{ ...calls[1], id: "new" }] },
    says("Finished"),
  );
  assert.equal((await run()).isError, false);
  assert.equal(execute.mock.callCount(), 3);
  assert.equal(requests[1].messages.at(-2).content[0].text, file);
  assert.match(requests[1].messages.at(-1).content[0].text, /same bash output as tool result 1/);
  assert.equal(requests[2].messages.at(-1).content[0].text, file);
});

test("subagent: retry a textual call once between valid calls, execute only structured calls", async t => {
  const { calls, ctx, replies, requests, run, usage } = await workerFixture(t);
  const execute = t.mock.method(ctx, "executeTool");
  const malformed = says('<tool_call>{"name":"read","arguments":');
  const read = { stopReason: "toolUse", content: [calls[0]] };
  replies.push(malformed, read, says("Finished"));
  const fixed = await run();
  assert.equal(fixed.isError, false);
  assert.match(fixed.content[0].text, /^Task 1: Finished/);
  assert.equal(execute.mock.callCount(), 1);
  assert.equal(usage.mock.callCount(), 3);
  assert.equal(requests[1].messages.at(-2).content, malformed.content);
  assert.match(requests[1].messages.at(-1).content, /Re-issue/);
  replies.push(malformed, malformed);
  const failed = await run();
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /tool call.*partial changes/i);
  assert.equal(requests.length, 5);
  assert.equal(execute.mock.callCount(), 1);
  replies.push(malformed, read, malformed, read, says("Finished"));
  assert.match((await run()).content[0].text, /^Task 1: Finished/, "a valid call allows another retry");
  assert.equal(requests.length, 10);
  replies.push(...Array(49).fill(read), malformed);
  assert.equal((await run()).isError, true);
  assert.equal(requests.length, 10 + 50, "repair cannot extend the turn limit");
});

test("subagent: a worker that reaches a limit reports what it found and is marked unfinished", async t => {
  const { calls, ctx, replies, requests, run } = await workerFixture(t);
  const execute = t.mock.method(ctx, "executeTool");
  const read = { stopReason: "toolUse", content: [calls[0]] };
  const reads = count => ({ stopReason: "toolUse", content: Array(count).fill(calls[0]) });
  const early = async () => {
    const report = await run();
    assert.equal(report.isError, false);
    assert.match(report.content[0].text, /^Task 1: \[Stopped early\. The task may be unfinished\.\]\nFindings/);
    // Some chat templates reject a user message right after tool results.
    const last = requests.at(-1).messages.at(-1);
    assert.equal(last.role, "toolResult");
    assert.match(last.content.at(-1).text, reportNote);
    assert.doesNotMatch(JSON.stringify(requests.at(-2).messages), reportNote);
  };
  const busy = { stopReason: "error", errorMessage: "503 server overloaded" };
  replies.push(busy, busy, ...Array(49).fill(read), says("Findings"));
  await early();
  assert.equal(requests.length, 52, "retries add requests within a turn");
  assert.match(requests.at(-1).messages.at(-1).content.at(-1).text, /your turn limit/);
  replies.push(...Array(50).fill(read));
  assert.match((await run()).content[0].text, /Failed\. No final report/);
  assert.equal(requests.length, 102);

  // The context fills up long before the turn limit.
  requests.length = 0;
  replies.push(read, { ...read, usage: { totalTokens: 21000 } }, says("Findings"));
  await early();
  assert.equal(requests.length, 3);

  // Tool calls run out exactly, or a batch would pass the limit. That batch does not run.
  const small = t.mock.method(ctx, "executeTool", async () => ({ result: { content: [{ type: "text", text: "ok" }] }, isError: false }));
  replies.push(reads(200), says("Findings"));
  await early();
  assert.equal(small.mock.callCount(), 200);
  replies.push(reads(150), reads(51), says("Findings"));
  await early();
  assert.equal(small.mock.callCount(), 350);

  // A reply that was cut off is not an answer, but a cut-off report still is.
  replies.push(read, { ...says("Half an ans"), stopReason: "length" }, { ...says("Findings, cut"), stopReason: "length" });
  await early();
  assert.ok(execute.mock.callCount() > 0);
});

test("subagent: a request that overflows the server is asked once more without the newest results", async t => {
  const { calls, file, replies, requests, run } = await workerFixture(t);
  const overflow = { stopReason: "error", errorMessage: "the request exceeds the available context size, try increasing it" };
  const both = { stopReason: "toolUse", content: calls };
  replies.push(both, both, overflow, says("Findings"));
  const report = await run();
  assert.match(report.content[0].text, /Stopped early.*Findings/s);
  const texts = requests[3].messages.filter(m => m.role === "toolResult").map(m => m.content.map(c => c.text));
  assert.equal(texts[0][0], file, "older results stay");
  assert.deepEqual(texts[2], ["[text omitted]"]);
  assert.equal(texts[3][0], "[tool failed]");
  assert.match(texts[3][1], reportNote);

  // The request for the report can be the one that does not fit.
  requests.length = 0;
  replies.push({ ...both, usage: { totalTokens: 21000 } }, overflow, says("Findings"));
  assert.match((await run()).content[0].text, /Stopped early.*Findings/s);
  assert.match(requests[1].messages.at(-1).content.at(-1).text, reportNote);
  assert.match(requests[2].messages.at(-1).content.at(-1).text, reportNote);

  requests.length = 0;
  replies.push(both, overflow, overflow);
  assert.match((await run()).content[0].text, /Failed\. Model stopped \(error\): the request exceeds/);
  assert.equal(requests.length, 3);
  replies.push(overflow);
  assert.match((await run()).content[0].text, /Failed\. Model stopped \(error\): the request exceeds/);
  assert.equal(requests.length, 4, "nothing to report yet, and the same prompt would fail again");
});

test("subagent: server errors are retried like the main agent's and reported in the server's words", async t => {
  const { replies, requests, retry, run } = await workerFixture(t);
  const busy = { stopReason: "error", errorMessage: "503 server overloaded" };
  replies.push(busy, busy, says("Finished"));
  assert.match((await run()).content[0].text, /^Task 1: Finished/);
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[2].messages, requests[0].messages);
  replies.push(busy, busy, busy);
  assert.match((await run()).content[0].text, /Failed\. Model stopped \(error\): 503 server overloaded\. Check/);
  assert.equal(requests.length, 6);
  replies.push({ stopReason: "error", errorMessage: "400 bad\n template\u001b[2J " + "x".repeat(1000) });
  const { text } = (await run()).content[0];
  assert.match(text, /\(error\): 400 bad template/);
  assert.ok(!text.includes("\u001b") && text.length < 450, text);
  assert.equal(requests.length, 7, "an error that would come back is not retried");
  retry.enabled = false;
  replies.push(busy);
  await run();
  assert.equal(requests.length, 8);

  // Cancelling also ends the wait before a retry.
  Object.assign(retry, { enabled: true, baseDelayMs: 60000 });
  replies.push(busy);
  const abort = new AbortController();
  const waiting = run(abort.signal);
  await new Promise(resolve => setTimeout(resolve, 20));
  abort.abort();
  await assert.rejects(waiting, { name: "AbortError" });
  assert.equal(requests.length, 9);
});

test("subagent: retry replies of doubled tool names without replaying or running them", async t => {
  const { calls, ctx, replies, requests, run } = await workerFixture(t);
  const execute = t.mock.method(ctx, "executeTool");
  const reply = (...names) => ({ stopReason: "toolUse", content: names.map(name => ({ type: "toolCall", id: name, name, arguments: {} })) });
  const read = { stopReason: "toolUse", content: [calls[0]] };
  replies.push(reply("bash.bash"), reply("bash.bash", "read.read"), read, says("Finished"));
  const fixed = await run();
  assert.equal(fixed.isError, false);
  assert.match(fixed.content[0].text, /Finished/);
  assert.deepEqual(execute.mock.calls.map(call => call.arguments[0]), ["read"]);
  const [first, second, third, last] = requests.map(request => request.messages);
  for (const retry of [second, third]) {
    assert.match(retry[0].content, /Unknown tool\. Nothing ran/);
    assert.deepEqual([{ ...retry[0], content: first[0].content }, ...retry.slice(1)], first, "only the note differs");
  }
  assert.deepEqual(last[0], first[0], "the note is gone after a valid call");
  assert.equal(last.length, 4);
  const before = requests.length;
  replies.push(...Array(4).fill(reply("bash.bash")));
  assert.match((await run()).content[0].text, /Failed\. Worker kept using invalid doubled tool names/);
  assert.equal(requests.length, before + 4, "the fourth in a row stops a worker with nothing to report");
  replies.push(...Array(3).fill(reply("bash.bash")), read, ...Array(4).fill(reply("bash.bash")), says("Findings"));
  assert.match((await run()).content[0].text, /Stopped early.*Findings/s);
  assert.equal(requests.length, before + 4 + 9, "a valid call resets the count");
  assert.equal(execute.mock.callCount(), 2);
});

test("subagent: an unavailable tool or invalid arguments return an error, and only valid calls run", async t => {
  const { calls, ctx, registered, replies, requests, run } = await workerFixture(t);
  const execute = t.mock.method(ctx, "executeTool");
  const named = name => ({ type: "toolCall", id: name, name, arguments: {} });
  const reply = (...content) => ({ stopReason: "toolUse", content });
  const broken = { ...calls[0], id: "broken", argumentsError: "Unexpected end of input" };
  registered.push({ name: "read.read" }, { name: "edit" });
  // Doubled next to a valid call, registered under that dotted name, not offered here, and broken.
  replies.push(reply(named("bash.bash"), calls[0]), reply(named("read.read"), named("edit")), reply(broken), reply(calls[0]), says("Finished"));
  const report = await run();
  assert.equal(report.isError, false);
  assert.match(report.content[0].text, /^Task 1: Finished/);
  assert.deepEqual(execute.mock.calls.map(call => call.arguments[0]), ["read", "read"]);
  const results = requests.at(-1).messages.filter(m => m.role === "toolResult");
  assert.deepEqual(results.map(m => [m.toolCallId, m.isError]),
    [["bash.bash", true], ["read", false], ["read.read", true], ["edit", true], ["broken", true], ["read", false]]);
  assert.equal(results[0].content[0].text, "Tool bash.bash is not available. Use one of: read, bash.");
  assert.match(results[4].content[0].text, /Invalid arguments for tool read: Unexpected end/);

  const before = requests.length;
  replies.push(...Array(3).fill(reply(named("foo"))));
  assert.match((await run()).content[0].text, /Failed\. Worker kept making invalid tool calls/);
  assert.equal(requests.length, before + 3);
  replies.push(reply(calls[0]), ...Array(3).fill(reply(broken)), says("Findings"));
  assert.match((await run()).content[0].text, /Stopped early.*Findings/s);
  assert.equal(execute.mock.callCount(), 3);
});

test("subagent: reads overlap, work runs in order and stops at an unfinished task, and a batch shares its report space", async t => {
  const { ctx, requests, run } = await workerFixture(t);
  const answer = { role: "assistant", stopReason: "stop", usage: {}, content: [{ type: "text", text: "x".repeat(20000) }] };
  let open = 0, peak = 0;
  const failing = new Set();
  ctx.modelRegistry.streamSimple = (_model, { messages }) => ({ async result() {
    requests.push(messages);
    peak = Math.max(peak, ++open);
    await new Promise(resolve => setImmediate(resolve));
    open--;
    return failing.has(messages[1].content.split("\n")[0]) ? { ...answer, stopReason: "error" } : answer;
  } });
  const started = () => requests.map(messages => messages[1].content.split("\n")[0]);
  const tasks = Array.from({ length: 8 }, (_, i) => "Task " + i);
  const reads = await run(undefined, tasks);
  assert.equal(peak, 3);
  assert.deepEqual(started(), tasks);
  assert.equal(reads.isError, false);
  assert.match(requests[0][1].content, /at most 6000 characters/);
  for (const { text } of reads.content.slice(1)) assert.equal(text.match(/x+/)[0].length, 6000);
  const single = await run(undefined, ["One"]);
  assert.equal(single.content[0].text.match(/x+/)[0].length, 16000);
  assert.equal(requests.at(-1)[0].content, requests[0][0].content, "servers can reuse the system prompt across batches");

  peak = requests.length = 0;
  failing.add("Task 2");
  const edits = await run(undefined, tasks.slice(0, 5), "work");
  assert.equal(peak, 1);
  assert.deepEqual(started(), ["Task 0", "Task 1", "Task 2"]);
  assert.equal(edits.isError, true);
  assert.equal(edits.content[0].text, "Task 1 OK, Task 2 OK, Task 3 failed, Task 4 skipped, Task 5 skipped\n");
  assert.deepEqual(edits.details.pion.tasks, ["OK", "OK", "failed", "skipped", "skipped"]);
  assert.match(edits.content[3].text, /Failed.*partial changes/);
  assert.equal(edits.content[4].text, "Task 4: Not started, since an earlier task did not finish.");

  // Cancelling stops the queue instead of moving on to the next edit.
  requests.length = 0;
  const abort = new AbortController();
  const cancelled = run(abort.signal, ["A", "B"], "work");
  while (!requests.length) await null;
  abort.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  assert.equal(requests.length, 1);
});

test("subagent: tool calls stay serial with private histories, even if a sibling's call rejects", async t => {
  const { subagentHistory } = await import("../lib/subagent.mjs");
  const { calls, ctx, replies, run } = await workerFixture(t);
  const reading = { stopReason: "toolUse", content: [calls[0]] };
  replies.push(reading, reading, says("Done"));
  const events = [];
  ctx.executeTool = async () => {
    const history = subagentHistory.getStore();
    const task = history[1].content.split("\n")[0];
    events.push(["start", task, history.map(m => m.role)]);
    await new Promise(resolve => setImmediate(resolve));
    events.push(["end", task, subagentHistory.getStore() === history]);
    if (task === "First") throw new Error("failed dispatch");
    return { result: { content: [{ type: "text", text: "ok" }] }, isError: false };
  };
  const report = await run(undefined, ["First", "Second"]);
  assert.deepEqual(events, [
    ["start", "First", ["system", "user"]], ["end", "First", true],
    ["start", "Second", ["system", "user"]], ["end", "Second", true],
  ]);
  assert.equal(subagentHistory.getStore(), undefined);
  assert.equal(report.content[0].text, "Task 1 failed, Task 2 OK\n");
  assert.equal(report.content[2].text, "Task 2: Done");
});

test("subagent: cancellation stops a sibling's queued tool call before dispatch", async t => {
  const { calls, ctx, replies, run } = await workerFixture(t);
  const reading = { stopReason: "toolUse", content: [calls[0]] };
  replies.push(reading, reading);
  const abort = new AbortController();
  const execute = t.mock.method(ctx, "executeTool", async () => {
    await new Promise(resolve => setImmediate(resolve));
    abort.abort();
    return { result: { content: [] }, isError: false };
  });
  await assert.rejects(run(abort.signal, ["First", "Second"]), { name: "AbortError" });
  assert.equal(execute.mock.callCount(), 1);
});

test("subagent: an edit that stopped early keeps the next edit from starting, but not the next read", async t => {
  const { calls, replies, requests, run } = await workerFixture(t);
  const full = { stopReason: "toolUse", content: [calls[0]], usage: { totalTokens: 21000 } };
  replies.push(full, says("Half done"));
  const edits = await run(undefined, ["First", "Second"], "work");
  assert.equal(edits.content[0].text, "Task 1 stopped early, Task 2 skipped\n");
  assert.deepEqual(edits.details.pion.tasks, ["stopped early", "skipped"]);
  assert.match(edits.content[1].text, /may be unfinished\.\]\nHalf done/);
  assert.equal(edits.isError, true);
  assert.equal(requests.length, 2);
  // All three overlap, so the third answers before the first two report.
  replies.push(full, full, says("All"), says("Some"), says("Some"));
  const reads = await run(undefined, ["First", "Second", "Third"]);
  assert.equal(reads.content[0].text, "Task 1 stopped early, Task 2 stopped early, Task 3 OK\n");
  assert.deepEqual(reads.details.pion.tasks, ["stopped early", "stopped early", "OK"]);
  assert.equal(reads.isError, false);
});

/** The subagent extension by itself, with these settings per server in models.json. */
async function subagentWith(t, servers) {
  const models = join(agentDir, "models.json");
  writeFileSync(models, JSON.stringify({ providers: Object.fromEntries(
    Object.entries(servers).map(([id, settings]) => [id, { baseUrl: "http://127.0.0.1:9/v1", ...settings }])) }));
  t.after(() => rmSync(models, { force: true }));
  const loaded = await discoverAndLoadExtensions([join(PKG_ROOT, "extensions", "subagent.ts")], cwd, agentDir);
  assert.deepEqual(loaded.errors, []);
  return { ...await workerFixture(t, loaded), models, command: loaded.extensions[0].commands.get("subagents") };
}

test("subagent: maxSubagents sets how many reads overlap for its own server and allows a larger batch", async t => {
  const { ctx, run, tool } = await subagentWith(t, { big: { maxSubagents: 12 }, small: { maxSubagents: 1 }, other: {} });
  assert.equal(tool.parameters.properties.tasks.maxItems, 12);
  assert.equal(ext("subagent.ts").tools.get("subagent").definition.parameters.properties.tasks.maxItems, 8);
  let open = 0, peak = 0;
  ctx.modelRegistry.streamSimple = () => ({ async result() {
    peak = Math.max(peak, ++open);
    await new Promise(resolve => setImmediate(resolve));
    open--;
    return { role: "assistant", usage: {}, ...says("Finished") };
  } });
  const tasks = Array.from({ length: 12 }, (_, i) => "Task " + i);
  for (const [provider, mode, expected] of [["big", "read", 12], ["small", "read", 1], ["other", "read", 3], ["big", "work", 1]]) {
    peak = 0;
    ctx.model = { ...ctx.model, provider };
    assert.equal((await run(undefined, tasks, mode)).isError, false);
    assert.equal(peak, expected, `${provider} ${mode}`);
  }
});

const noMemory = { stopReason: "error", errorMessage: "400 oMLX prefill memory guard rejected this prompt: Prefill would require ~50.1 GB peak" };

test("subagent: a server that runs out of memory gets fewer workers at once for the rest of the session", async t => {
  const { ctx, retry, run } = await subagentWith(t, { omlx: { maxSubagents: 12 }, other: {} });
  retry.enabled = false;
  const notices = [];
  ctx.ui.notify = (text, level) => notices.push([level, text]);
  let open = 0, peak = 0, fits = 3, asked = [];
  ctx.modelRegistry.streamSimple = (_model, { messages }) => ({ async result() {
    const task = messages[1].content.split("\n")[0];
    asked.push(task);
    peak = Math.max(peak, ++open);
    const refused = open > fits;
    const reply = refused ? noMemory : says("Report on " + task);
    // A refusal comes back before any answer, so the limit drops before a slot is free.
    for (let i = refused ? 1 : 3; i; i--) await new Promise(resolve => setImmediate(resolve));
    open--;
    return { role: "assistant", usage: {}, ...reply };
  } });
  const batch = async (provider, count) => {
    peak = 0;
    asked = [];
    ctx.model = { ...ctx.model, provider };
    const tasks = Array.from({ length: count }, (_, i) => "Task " + i);
    const { content, isError } = await run(undefined, tasks);
    assert.equal(isError, false, content[0].text);
    assert.deepEqual(content.slice(1).map(c => c.text), tasks.map((task, i) => `Task ${i + 1}: Report on ${task}`));
    return peak;
  };
  assert.equal(await batch("omlx", 12), 12);
  // Nine requests failed together, which halved the limit once. Six were still too many.
  assert.deepEqual(notices.map(([level, text]) => [level, text.match(/run (\w+) at a time/)[1]]), [["warning", "6"], ["warning", "3"]]);
  assert.equal(notices[1][1], "Pion: omlx ran out of memory. Subagents now run 3 at a time, for this session only. To make this permanent: /subagents 3");
  assert.equal(await batch("omlx", 12), 3, "the next call starts at the lowered number");
  assert.equal(notices.length, 2);

  // Another server keeps its own number. Tasks that already began go before new ones.
  fits = 1;
  assert.equal(await batch("other", 4), 3);
  assert.deepEqual(asked.slice(0, 3), ["Task 0", "Task 1", "Task 2"]);
  assert.equal(asked.at(-1), "Task 3");
  assert.match(notices[2][1], /other ran out of memory.*run one at a time, for this session only\. To make this permanent: \/subagents 1$/);
  assert.equal(await batch("other", 4), 1);
  assert.equal(notices.length, 3);
});

test("subagent: /subagents shows and changes the number for the active model's server", async t => {
  const { ctx, retry, run, command, models } = await subagentWith(t, { omlx: {}, other: { maxSubagents: 4 } });
  const { providerState } = await import("../lib/provider-state.mjs");
  retry.enabled = false;
  const notices = [];
  ctx.ui.notify = (text, level) => notices.push([level, text]);
  const reply = async (args, level, pattern) => {
    await command.handler(args, ctx);
    const [shown, text] = notices.pop();
    assert.equal(shown, level, text);
    assert.match(text, pattern);
  };
  await reply("", "error", /Select a model first/);
  ctx.model = { ...ctx.model, provider: "other" };
  await reply("", "info", /other runs up to 4 read-only subagents at once \(set by you\)/);
  ctx.model = { ...ctx.model, provider: "omlx" };
  await reply("", "info", /omlx runs up to 3 read-only subagents at once \(Pion's default\)\. Use \/subagents <1-16> to change it.*edit always run one after another/);
  for (const wrong of ["0", "17", "2.5", "-1", "lots", "3 4"]) await reply(wrong, "error", /from 1 to 16/);

  let open = 0, peak = 0, fits = 16;
  ctx.modelRegistry.streamSimple = () => ({ async result() {
    peak = Math.max(peak, ++open);
    const refused = open > fits;
    for (let i = refused ? 1 : 3; i; i--) await new Promise(resolve => setImmediate(resolve));
    open--;
    return { role: "assistant", content: [], usage: {}, ...(refused ? noMemory : says("Done")) };
  } });
  const batch = async () => { peak = 0; assert.equal((await run(undefined, Array(8).fill("Task"))).isError, false); return peak; };
  // It works at once, and the next session finds it in the file.
  await reply("6", "info", /omlx now runs up to 6.*Saved in models\.json.*server's memory/);
  assert.equal(await batch(), 6);
  assert.deepEqual(JSON.parse(readFileSync(models, "utf8")).providers.omlx, { baseUrl: "http://127.0.0.1:9/v1", maxSubagents: 6 });
  await reply("", "info", /runs up to 6 .*set by you/);

  // What Pion lowered can be raised again.
  fits = 3;
  await batch();
  assert.match(notices.pop()[1], /run 3 at a time/);
  assert.equal(providerState.subagents.get("omlx").lowered, 3);
  await reply("", "info", /runs up to 3 .*lowered from 6 because it ran out of memory\. Use \/subagents 6 to try 6 again/);
  fits = 16;
  assert.equal(await batch(), 3);
  await reply("6", "info", /now runs up to 6/);
  assert.equal(await batch(), 6);

  await reply("2", "info", /now runs up to 2 read-only subagents at once\. Saved in models\.json for later sessions\.$/);
  await reply("12", "info", /more than 8 tasks after you restart/);
  // A new session loads the extension again. It keeps the saved number, not the lowered one.
  providerState.subagents.get("omlx").lowered = 1;
  await discoverAndLoadExtensions([join(PKG_ROOT, "extensions", "subagent.ts")], cwd, agentDir);
  assert.deepEqual(providerState.subagents.get("omlx"), { most: 12, source: "models.json" });
  writeFileSync(models, "{ broken");
  await reply("5", "warning", /now runs up to 5 .*This session only.*Add "maxSubagents": 5 to omlx/);
  assert.equal(readFileSync(models, "utf8"), "{ broken");
  assert.equal(await batch(), 5);
  assert.deepEqual(command.getArgumentCompletions("1").map(c => c.value), ["1", "16"]);
});

test("subagent: a worker that runs out of memory alone reports what it has", async t => {
  const { calls, ctx, file, replies, requests, run } = await subagentWith(t, { omlx: {} });
  ctx.model = { ...ctx.model, provider: "omlx" };
  const read = { stopReason: "toolUse", content: [calls[0]] };
  replies.push(read, read, noMemory, says("Findings"));
  assert.match((await run()).content[0].text, /Stopped early.*Findings/s);
  const results = requests[3].messages.filter(m => m.role === "toolResult").map(m => m.content.map(c => c.text));
  assert.equal(results[0][0], file);
  assert.equal(results[1][0], "[text omitted]");
  assert.match(results[1][1], /the limit of the server's memory\. This is your last reply/);
  replies.push(noMemory);
  assert.match((await run()).content[0].text, /Failed\. Model stopped \(error\): 400 oMLX prefill memory guard/);
  assert.equal(requests.length, 5, "the same prompt alone would fail again");

  // Two workers: the first waits for the second, tries again alone, then reports.
  const { streamSimple } = ctx.modelRegistry, order = [];
  let finish;
  const first = [read, noMemory, noMemory, says("Findings")];
  const answer = reply => ({ role: "assistant", content: [], usage: {}, ...reply, timestamp: Date.now() });
  ctx.modelRegistry.streamSimple = (_model, { messages }) => ({ result() {
    const task = messages[1].content.split("\n")[0];
    order.push(task);
    if (task === "Second") return new Promise(resolve => { finish = () => { order.push("Second is done"); resolve(answer(says("All of it"))); }; });
    if (first.length === 3) setTimeout(() => finish(), 20);
    return answer(first.shift());
  } });
  const both = await run(undefined, ["First", "Second"]);
  assert.equal(both.content[0].text, "Task 1 stopped early, Task 2 OK\n");
  assert.match(both.content[1].text, /Findings/);
  assert.deepEqual(order, ["First", "Second", "First", "Second is done", "First", "First"]);
  ctx.modelRegistry.streamSimple = streamSimple;

  // Cancelling also reaches a worker that waits for the others.
  const abort = new AbortController();
  let open = 0;
  ctx.model = { ...ctx.model, provider: "elsewhere" };
  ctx.modelRegistry.streamSimple = (_model, _context, { signal }) => ({ result: () => open++ === 0
    ? { role: "assistant", content: [], usage: {}, ...noMemory }
    : new Promise(resolve => signal.addEventListener("abort", () => resolve({ role: "assistant", content: [], usage: {}, stopReason: "aborted" }))) });
  const waiting = run(abort.signal, ["A", "B"]);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(open, 2);
  abort.abort();
  await assert.rejects(waiting, { name: "AbortError" });
  assert.equal(open, 2, "nothing is sent after cancelling");
});

test("subagent: tell a server without memory from other failures", async () => {
  const { isOutOfMemory } = await import("../lib/subagent.mjs");
  const error = errorMessage => ({ stopReason: "error", errorMessage });
  for (const text of [noMemory.errorMessage,
    "oMLX memory guard: Request aborted mid-prefill: process memory limit exceeded (usage 45.1 GB)",
    "Memory limit exceeded during prefill (chunked) at 4096/9000 tokens: 45.1GB exceeds physical cap 44.0GB (after reclaim)",
    "Prefill context too large for available memory",
    "Request could not be admitted because no request or cache cleanup progress was observed for 60.0s (admission_paused).",
    "500 CUDA out of memory", "[METAL] Command buffer execution failed: Insufficient Memory"]) assert.ok(isOutOfMemory(error(text)), text);
  for (const reply of [error("503 server overloaded"), error("the request exceeds the available context size"), error(undefined),
    error("Request could not be admitted because store-cache cleanup stayed full for 60.0s"),
    { stopReason: "stop", errorMessage: "out of memory" }]) assert.ok(!isOutOfMemory(reply), reply.errorMessage);
});

test("subagent: a long success cannot hide another worker's failure when reports are trimmed", async t => {
  const { ctx, replies, run } = await workerFixture(t);
  replies.push(says("x".repeat(7990)), { stopReason: "error" });
  const batch = await run(undefined, ["Long", "Failed"]);
  assert.equal(batch.isError, true);
  const handlers = ext("read-guard.ts").handlers;
  const shown = async (batch, tokens) => {
    ctx.getContextUsage = () => ({ tokens, contextWindow: 32768 });
    await handlers.get("turn_start")[0]({}, ctx);
    const changed = await handlers.get("message_end")[0]({ message: { ...batch, role: "toolResult", toolName: "subagent" } }, ctx);
    return changed?.message.content ?? batch.content;
  };
  for (const room of [2000, 20, 0]) {
    const content = await shown(batch, 26624 - room);
    assert.match(content[0].text, /^Task 1 OK.*Task 2 failed/);
    if (room === 2000) assert.match(content[0].text, /Task 1: xxx.*output trimmed/s);
  }

  // Reports are sized to the parent's free room up front, so none is cut off the end.
  const tasks = Array.from({ length: 8 }, (_, i) => "Task " + i);
  for (const tokens of [4000, 14000, 20000, 24000]) {
    ctx.getContextUsage = () => ({ tokens, contextWindow: 32768 });
    replies.push(...tasks.map(() => says("Found it.\n".repeat(2000))));
    const content = await shown(await run(undefined, tasks), tokens);
    assert.equal(content.length, 9, `${tokens} tokens used`);
    const lengths = content.slice(1).map(c => c.text.length);
    assert.ok(Math.min(...lengths) >= 500 && new Set(lengths).size === 1, `${tokens}: ${lengths}`);
  }
});
