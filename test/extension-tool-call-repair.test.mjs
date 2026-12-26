// @ts-nocheck: drives pi's untyped internals (loaded extensions, editor state,
// provider wrappers). The value is in the runtime assertions against the pinned
// pi, not in static types.
//
// The tool-call-repair extension in the real pi loader (see extension-fixture.mjs).
// Its decisions have their own tests in tool-call-repair.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PKG_ROOT, cwd } from "./extension-fixture.mjs";

// The decision logic has its own unit tests (test/tool-call-repair.test.mjs);
// this drives the real message_end handler, which is where the wiring lives:
// which replies it ignores, that it asks pi exactly once, and that the bound
// is read from the conversation rather than from a variable beside it. The
// factory is re-run against a fake pi, as test/hardening-files.test.mjs does
// for the guard: the loaded instance closes over the loader's own pi, whose
// action methods refuse to run outside a session.
const { default: repairFactory } = await import(pathToFileURL(join(PKG_ROOT, "extensions/tool-call-repair.ts")).href);

/** One loaded copy of the extension, with everything it did to pi recorded.
 * Kept separate from firing so the once-a-session notice is observable: a
 * fresh factory per fire would reset it and the assertion could never fail. */
function repairHarness({ tools = ["bash", "read"] } = {}) {
  const sent = [], notices = [];
  let onMessageEnd;
  repairFactory({
    on: (name, handler) => { if (name === "message_end") onMessageEnd = handler; },
    getActiveTools: () => tools,
    sendMessage: (m, o) => sent.push({ ...m, ...o }),
  });
  assert.equal(typeof onMessageEnd, "function", "the extension must hook message_end");
  return {
    sent, notices,
    /** Fire one reply. `projection: null` stands for a session that cannot
     * supply one, so the bound is unreadable.
     * @returns the handler's own return value, which pi would apply to the message */
    fire: (message, projection = []) => onMessageEnd({ type: "message_end", message }, {
      cwd,
      ui: { notify: (text) => notices.push(text) },
      sessionManager: projection === null ? {} : { buildSessionProjection: () => ({ messages: projection }) },
    }),
  };
}

/** Fire a single reply through a fresh harness. */
async function fireMessageEnd(message, { projection = [], tools = ["bash", "read"] } = {}) {
  const harness = repairHarness({ tools });
  const result = await harness.fire(message, projection);
  return { sent: harness.sent, notices: harness.notices, result };
}

const assistantText = (text) => ({
  role: "assistant", stopReason: "stop", content: [{ type: "text", text }],
});

test("tool-call-repair: asks once when a reply holds a call the server could not parse", async () => {
  const dud = assistantText('<tool_call>\n{"name": "bash", "arguments": {"command": "ls"\n');
  const { sent, notices, result } = await fireMessageEnd(dud);
  // The guard that matters: returning a message here would let pi replace the
  // finalized assistant turn, which is how a forged tool call would get in.
  assert.equal(result, undefined, "the reply is never rewritten, only answered");
  assert.equal(sent.length, 1, "one follow-up, not a rewrite of what the model said");
  assert.equal(sent[0].deliverAs, "followUp");
  assert.equal(sent[0].customType, "pion-tool-call-repair");
  assert.equal(sent[0].display, false);
  assert.match(sent[0].content, /Re-issue it as a real tool call/);
  assert.equal(notices.length, 1, "the user is told why an extra request happened");

  // Already repaired in this run: the model had its one attempt.
  const again = await fireMessageEnd(dud, {
    projection: [{ role: "user" }, { role: "assistant" }, { role: "custom", customType: "pion-tool-call-repair" }],
  });
  assert.equal(again.sent.length, 0, "the bound comes from the conversation, so it really bounds");

  // A bound it cannot read is no bound: without a projection, do not nudge.
  const unreadable = repairHarness();
  assert.equal(await unreadable.fire(dud, null), undefined);
  assert.equal(unreadable.sent.length, 0, "an unreadable projection must not open the gate");
});

test("tool-call-repair: the notice is shown once a session, the nudge once a turn", async () => {
  const dud = assistantText('<tool_call>\n{"name": "bash", "arguments": {"command": "ls"\n');
  const harness = repairHarness();
  await harness.fire(dud, [{ role: "user" }]);
  // A second user turn earns a second nudge, but not a second explanation.
  await harness.fire(dud, [{ role: "user" }, { role: "assistant" }, { role: "user" }]);
  assert.equal(harness.sent.length, 2, "each user turn gets its own attempt");
  assert.equal(harness.notices.length, 1, "the explanation is not repeated every turn");
});

test("tool-call-repair: leaves every other reply alone", async () => {
  const cases = {
    // Text that WOULD qualify on its own, beside a call that really parsed:
    // without the toolCall check this one is nudged.
    "a real tool call next to markup": { role: "assistant", stopReason: "stop", content: [
      { type: "text", text: 'Also listing it: <tool_call>{"name": "read", "arguments": {"path": "."' },
      { type: "toolCall", id: "c1", name: "bash", arguments: {} }] },
    "ordinary prose": assistantText("All tests pass; I ran bash earlier."),
    "markup only in reasoning": { role: "assistant", stopReason: "stop", content: [
      { type: "thinking", thinking: '<tool_call>{"name":"bash"}' }, { type: "text", text: "Done." }] },
    "markup naming no live tool": assistantText('<tool_call>{"name": "browse_the_web"}'),
    "an aborted turn": { role: "assistant", stopReason: "aborted", content: [{ type: "text", text: '<tool_call>{"name":"bash"}' }] },
    "an errored turn": { role: "assistant", stopReason: "error", content: [{ type: "text", text: '<tool_call>{"name":"bash"}' }] },
    // Shaped exactly like a reply that would qualify, so only the role rejects it.
    "a message that is not the assistant's": { role: "custom", stopReason: "stop", content: [
      { type: "text", text: '<tool_call>{"name":"bash"' }] },
  };
  for (const [label, message] of Object.entries(cases)) {
    const { sent } = await fireMessageEnd(message);
    assert.equal(sent.length, 0, `${label} must not be nudged`);
  }
});

test("tool-call-repair: only turns pi rejected entirely for doubled names are hidden on retry", () => {
  const hooks = {};
  const flat = ["bash", "read"];
  const registered = [...flat, "foo.bar"];
  let active = flat;
  let stops = 0;
  const notices = [];
  repairFactory({
    on: (name, handler) => { hooks[name] = handler; },
    getActiveTools: () => active,
    getAllTools: () => registered.map(name => ({ name })),
    sendMessage: () => assert.fail("pi already continues after tool errors"),
  });
  const ctx = { abort: () => stops++, ui: { notify: text => notices.push(text) } };
  const system = { role: "system", content: "base", toolsAdded: [{ name: "bash" }], sections: { a: "b" } };
  const user = { role: "user", content: "show my working directory" };
  const pair = (name = "bash.bash") => [
    { role: "assistant", stopReason: "toolUse", content: [
      { type: "thinking", thinking: "private" },
      { type: "toolCall", id: "c", name, arguments: { command: "untrusted" } },
    ] },
    { role: "toolResult", toolCallId: "c", toolName: name, isError: true,
      content: [{ type: "text", text: "Tool " + name + " not found" }] },
  ];
  const retry = (...messages) => hooks.context_with_system({ messages }, ctx)?.messages;
  const original = [system, user, ...pair()];
  const saved = structuredClone(original);
  // A hint on a fresh request can itself trigger a doubled name.
  for (const id of ["Muse-Glimmer-1.5-30B", "other-model"]) {
    for (const tools of [flat, ["read"], [...flat, "foo.bar"]]) {
      active = tools;
      const messages = [{ ...system, toolsAdded: tools.map(name => ({ name })) }, user];
      const before = structuredClone(messages);
      const request = hooks.context_with_system({ messages }, { ...ctx, model: { id } });
      assert.deepEqual(request?.messages ?? messages, before);
      assert.deepEqual(messages, before);
    }
  }
  active = ["read"];
  assert.equal(retry(...original), undefined, "a disabled bash must not trigger a retry hint");
  active = flat;
  const cleaned = retry(...original);
  assert.deepEqual(original, saved);
  assert.equal(cleaned.length, 2);
  assert.deepEqual(cleaned[1], user);
  assert.match(cleaned[0].content, /^base\s+Unknown tool\. Nothing ran/);
  assert.doesNotMatch(cleaned[0].content, /private|untrusted|bash\.bash/);
  assert.deepEqual({ ...cleaned[0], content: "base" }, system);
  const valid = pair("bash");
  valid[1].isError = false;
  valid[1].content[0].text = "/work";
  assert.deepEqual(retry(...original, ...valid, user), [system, user, ...valid, user]);
  // Count reads instead of timing a scan. Copying the remaining conversation
  // at each assistant reply made even a chat without errors quadratic.
  const history = [system, user, ...Array.from({ length: 200 }, () => valid).flat()];
  let reads = 0;
  const messages = new Proxy(history, {
    get(target, key) { reads++; return Reflect.get(target, key); },
  });
  assert.equal(hooks.context_with_system({ messages }, ctx), undefined);
  assert.ok(reads < history.length * 10, `${reads} reads for ${history.length} messages`);
  assert.deepEqual(retry(...history, ...pair(), ...valid, ...pair(), user), [...history, ...valid, user]);
  const structured = { ...system, content: [{ type: "text", text: "base" }] };
  assert.equal(retry(structured, user, ...pair("read.read"))[0].content[1].type, "text");
  assert.equal(retry(user, ...pair()), undefined);
  for (const name of ["bash", "foo.bar", "foo.foo", "x.bash", "bash.bash.bash", "bash.read"]) {
    assert.equal(retry(system, user, ...pair(name)), undefined);
  }
  registered.push("bash.bash");
  assert.equal(retry(...original), undefined);
  registered.pop();
  active.push("bash.bash");
  assert.equal(retry(...original), undefined);
  active.pop();
  for (const change of [
    (a, r) => { r.isError = false; },
    (a, r) => { r.toolName = "read"; },
    (a, r) => { r.toolCallId = "other"; },
    (a, r) => { r.toolCallId = a.content[1].id = ""; },
    (a, r) => { r.content[0].text += " extra"; },
    (a, r) => { r.content.push({ type: "text", text: "extra" }); },
    a => { a.content.push(valid[0].content[1]); },
  ]) {
    const p = pair();
    change(...p);
    assert.equal(retry(system, user, ...p), undefined);
  }
  // Seen with Glimmer 1.5: one bad call, then two in one reply, then another.
  const batch = (...names) => {
    const turns = names.map((name, i) => {
      const [message, result] = pair(name);
      message.content[1].id = result.toolCallId = "c" + i;
      return [message, result];
    });
    const [first] = turns[0];
    first.content = [first.content[0], ...turns.map(([message]) => message.content[1])];
    return [first, ...turns.map(([, result]) => result)];
  };
  const both = batch("bash.bash", "read.read");
  const hidden = retry(system, user, ...pair(), ...both, ...pair());
  assert.equal(hidden.length, 2);
  assert.match(hidden[0].content, /Unknown tool\. Nothing ran/);
  assert.deepEqual(retry(system, user, ...both, ...valid), [system, user, ...valid]);
  // Any sibling that is not itself a rejected double keeps the turn whole.
  assert.equal(retry(system, user, ...batch("bash.bash", "foo.foo")), undefined);
  assert.equal(retry(system, user, ...both.slice(0, 2)), undefined, "a missing result");
  assert.equal(retry(system, user, both[0], both[2], both[1]), undefined, "results out of order");
  const mixed = batch("bash.bash", "read");
  mixed[2].isError = false;
  mixed[2].content[0].text = "contents";
  assert.equal(retry(system, user, ...mixed), undefined);

  const end = ([message, ...toolResults]) => hooks.turn_end({ message, toolResults }, ctx);
  hooks.agent_start();
  for (const reset of [() => end(valid), () => end(mixed), () => hooks.agent_start()]) {
    end(pair());
    end(both);
    end(pair("read.read"));
    reset();
  }
  // A reply without calls is not a rejected one.
  end([{ role: "assistant", stopReason: "stop", content: [] }]);
  end(pair());
  end(both);
  end(pair());
  assert.equal(stops, 0);
  end(both);
  assert.equal(stops, 1);
  assert.equal(notices.length, 1);
});
