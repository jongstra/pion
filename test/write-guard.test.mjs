import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { seenContents, writeKey, writeRefusal } from "../lib/write-guard.mjs";

test("writeKey normalizes relative segments and ~ but preserves case", () => {
  const cwd = "/repo";
  assert.equal(writeKey("sub/../a.md", cwd), "/repo/a.md");
  assert.equal(writeKey("/repo/a.md", cwd), "/repo/a.md");
  // case preserved: on a case-sensitive FS A.md and a.md are different files,
  // so a lowercased key would let a read of one green-light a blind write of
  // the other.
  assert.equal(writeKey("A.md", cwd), "/repo/A.md");
  assert.equal(writeKey("~/x.md", cwd), join(homedir(), "x.md"));
});

test("writeRefusal names the file and teaches read-first + the overlap recovery", () => {
  const msg = writeRefusal("/repo/datasets.md");
  assert.ok(msg.includes("/repo/datasets.md"));
  assert.ok(/read/i.test(msg), "should tell the model to read first");
  assert.ok(/overlap/i.test(msg), "should mention the non-overlapping-edit recovery");
});

test("seenContents: what a full read showed, what a write put there, and that with the model's own edits, newest first", () => {
  let calls = 0;
  /** @type {any[]} */ const messages = [];
  const did = (/** @type {string} */ name, /** @type {object} */ input, /** @type {any} */ content = [{ type: "text", text: "" }], isError = false) => {
    const id = `c${++calls}`;
    messages.push({ role: "assistant", content: [{ type: "text", text: "…" }, { type: "toolCall", id, name, arguments: input }] }, { role: "toolResult", toolCallId: id, isError, content });
  };
  const text = (/** @type {string} */ value) => [{ type: "text", text: value }];
  const seen = () => seenContents(messages, (path) => path === "/f");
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
