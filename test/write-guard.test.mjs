import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { shouldBlockWrite, writeKey, writeRefusal } from "../lib/write-guard.mjs";

test("shouldBlockWrite blocks only an existing file the model has not seen", () => {
  assert.equal(shouldBlockWrite({ exists: true, seen: false }), true);
  // read or successfully edited this session → an informed rewrite, allow it
  assert.equal(shouldBlockWrite({ exists: true, seen: true }), false);
  // creating a new file is always allowed
  assert.equal(shouldBlockWrite({ exists: false, seen: false }), false);
  assert.equal(shouldBlockWrite({ exists: false, seen: true }), false);
});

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
