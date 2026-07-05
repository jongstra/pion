import { test } from "node:test";
import assert from "node:assert/strict";
import { parseModelList } from "../lib/provider-models.mjs";

test("parses OpenAI-style /v1/models response", () => {
  const body = { object: "list", data: [{ id: "qwen2.5-coder" }, { id: "llama-3.3-70b" }] };
  assert.deepEqual(parseModelList(body), ["qwen2.5-coder", "llama-3.3-70b"]);
});

test("tolerates garbage", () => {
  assert.deepEqual(parseModelList(null), []);
  assert.deepEqual(parseModelList({ data: "nope" }), []);
  assert.deepEqual(parseModelList({ data: [{ id: 42 }, {}] }), []);
});
