import { test } from "node:test";
import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveToolPath } from "../lib/paths.mjs";
import { fileVersion, writeHistory, writeRefusal } from "../lib/write-guard.mjs";

test("resolveToolPath normalizes relative segments and ~ but preserves case", () => {
  const cwd = "/repo";
  assert.equal(resolveToolPath("sub/../a.md", cwd), "/repo/a.md");
  assert.equal(resolveToolPath("/repo/a.md", cwd), "/repo/a.md");
  // case preserved: on a case-sensitive FS A.md and a.md are different files,
  // so a lowercased key would let a read of one green-light a blind write of
  // the other.
  assert.equal(resolveToolPath("A.md", cwd), "/repo/A.md");
  assert.equal(resolveToolPath("~/x.md", cwd), join(homedir(), "x.md"));
});

test("writeRefusal names the file and teaches read-first + the overlap recovery", () => {
  const msg = writeRefusal("/repo/datasets.md");
  assert.ok(msg.includes("/repo/datasets.md"));
  assert.ok(/read/i.test(msg), "should tell the model to read first");
  assert.ok(/overlap/i.test(msg), "should mention the non-overlapping-edit recovery");
  // Without a version there is nothing to be told of: no way past it but reading.
  assert.ok(msg.startsWith('Pion: write refused: "/repo/datasets.md" already exists, and you have not seen in full what is in it now'));
  assert.doesNotMatch(msg, /send another write for this file/);
});

test("a refusal carries the version of the file, before anything the model chose, and toldOf finds it again", () => {
  const stat = statSync(new URL(import.meta.url), { bigint: true });
  const version = fileVersion(stat);
  assert.ok(version.startsWith(`file of ${stat.size} bytes, last changed ${stat.mtime.toISOString()}, version `));
  const refusal = writeRefusal("/f", version);
  assert.ok(refusal.startsWith(`Pion: write refused (${version}): "/f" already exists, and you have not seen in full what is in it now`));
  assert.match(refusal, /send another write for this file/);
  const call = (/** @type {string} */ id, /** @type {string} */ name, /** @type {object} */ input) => ({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: input }] });
  const ended = (/** @type {string} */ id, /** @type {string} */ text, isError = true) => ({ role: "toolResult", toolCallId: id, isError, content: [{ type: "text", text }] });
  const told = (/** @type {any[]} */ messages, /** @type {string | undefined} */ current = undefined) =>
    writeHistory(messages, path => path === "/f", current).toldOf(version);
  assert.equal(told([call("1", "write", { path: "/f" }), ended("1", refusal)]), true);
  assert.equal(told([]), false);
  assert.equal(told([call("1", "write", { path: "/other" }), ended("1", refusal)]), false, "another file");
  assert.equal(told([call("1", "edit", { path: "/f" }), ended("1", refusal)]), false, "another tool");
  assert.equal(told([call("1", "write", { path: "/f" }), ended("1", refusal, false)]), false, "a call that went through");
  assert.equal(told([call("1", "write", { path: "/f" }), ended("1", writeRefusal("/f", version.split(", version ")[0]))]), false, "legacy warning");
  assert.equal(told([call("1", "write", { path: "/f" }), ended("1", writeRefusal("/f"))]), false, "no version");
  // A path cannot dress up as a version: whatever the model chose comes after it.
  const forged = `Pion: write access to "(${version}):" is blocked. Pion: write refused (${version}): `;
  assert.equal(told([call("1", "write", { path: "/f" }), ended("1", forged)]), false);
  assert.equal(told([ended("1", refusal)]), false, "a result without its call");
  // Told in the same message as the call that asks: the model sent both before it could read the answer.
  const two = { role: "assistant", content: [{ type: "toolCall", id: "a", name: "write", arguments: { path: "/f" } }, { type: "toolCall", id: "b", name: "write", arguments: { path: "/f" } }] };
  assert.equal(told([two, ended("a", refusal)], "b"), false);
  assert.equal(told([two, ended("a", refusal), call("c", "write", { path: "/f" })], "c"), true, "in its next message it has read it");
  assert.equal(told([two, ended("a", refusal)], "unknown"), true, "a call the conversation does not hold is in no message");
  const anonymous = { ...two, content: two.content.map(c => ({ ...c, id: "" })) };
  assert.equal(told([anonymous, ended("", refusal)], ""), false, "the second anonymous write is still in the same turn");
  assert.equal(told([anonymous, ended("", refusal), ended("", refusal)], ""), true, "a worker only sees completed turns");
});

test("reused tool IDs pair results in call order within one assistant turn", () => {
  for (const id of ["", "repeated"]) {
    const calls = { role: "assistant", content: ["a", "b"].map(path => ({ type: "toolCall", id, name: "read", arguments: { path } })) };
    const results = ["A", "B", "orphan"].map(text => ({ role: "toolResult", toolCallId: id, content: [{ type: "text", text }] }));
    const history = [calls, ...results];
    assert.deepEqual(writeHistory(history, path => path === "a").contents, ["A"]);
    assert.deepEqual(writeHistory(history, path => path === "b").contents, ["B"]);
    assert.deepEqual(writeHistory([calls, { role: "assistant" }, results[0]], () => true).contents, []);
  }
});

test("writeHistory: what a full read showed, what a write put there, and that with the model's own edits, newest first", () => {
  let calls = 0;
  /** @type {any[]} */ const messages = [];
  const did = (/** @type {string} */ name, /** @type {object} */ input, /** @type {any} */ content = [{ type: "text", text: "" }], isError = false) => {
    const id = `c${++calls}`;
    messages.push({ role: "assistant", content: [{ type: "text", text: "…" }, { type: "toolCall", id, name, arguments: input }] }, { role: "toolResult", toolCallId: id, isError, content });
  };
  const text = (/** @type {string} */ value) => [{ type: "text", text: value }];
  const seen = () => writeHistory(messages, path => path === "/f").contents;
  messages.push({ role: "user", content: "write /f" }, { role: "custom", customType: "x", content: "/f" }, { role: "branchSummary" });
  assert.deepEqual(seen(), []);
  did("read", { path: "/other" }, text("no"));
  did("read", { path: "/f", limit: 5 }, text("a part"));
  did("read", { path: "/f" }, [{ type: "image", data: "…" }]);
  did("read", { path: "/f" }, text("failed"), true);
  did("grep", { path: "/f" }, text("a line"));
  assert.deepEqual(seen(), [], "a part, an image, a failure and another tool show nothing");
  did("read", { file_path: "/f", offset: null, limit: null }, [{ type: "text", text: "a b c\n" }]);
  assert.deepEqual(seen(), ["a b c\n"]);
  did("edit", { path: "/f", edits: [{ oldText: "c", newText: "C" }, { oldText: "a", newText: "A" }] });
  did("edit", { path: "/f", edits: JSON.stringify([{ oldText: "b", newText: "B" }]) });
  did("edit", { path: "/f", edits: { oldText: "A", newText: "a" } });
  assert.deepEqual(seen(), ["a B C\n", "A B C\n", "A b C\n", "a b c\n"]);
  // Not to the letter: an old text that is not there, there twice, or two that overlap.
  did("edit", { path: "/f", edits: [{ oldText: "x", newText: "y" }] });
  did("edit", { path: "/f", edits: [{ oldText: " ", newText: "_" }] });
  did("edit", { path: "/f", edits: [{ oldText: "a B", newText: "1" }, { oldText: "B C", newText: "2" }] });
  did("edit", { path: "/f", edits: [{ oldText: "", newText: "2" }] });
  did("edit", { path: "/f", edits: "not json" });
  did("edit", { path: "/f" });
  assert.equal(seen().length, 4);
  did("write", { path: "/f", content: "new" });
  did("write", { path: "/f", content: "refused" }, text("no"), true);
  assert.equal(seen()[0], "new");
  // A result without its call says nothing.
  messages.push({ role: "toolResult", toolCallId: "unknown", content: text("orphan") });
  assert.equal(seen().length, 5);
});
