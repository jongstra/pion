import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeContextWindows, nativeModelsUrl, parseModelList } from "../lib/provider-models.mjs";

test("parses OpenAI-style /v1/models response", () => {
  const body = { object: "list", data: [{ id: "qwen2.5-coder" }, { id: "llama-3.3-70b" }] };
  assert.deepEqual(parseModelList(body), [{ id: "qwen2.5-coder" }, { id: "llama-3.3-70b" }]);
});

test("extracts context length from known non-standard fields, loaded beats max", () => {
  const body = {
    data: [
      { id: "a", max_context_length: 262144 },
      { id: "b", context_length: 32768 },
      { id: "c", max_model_len: 40960 },
      { id: "d", loaded_context_length: 4096, max_context_length: 262144 },
      { id: "e", max_context_length: -1 },
      { id: "f", context_window: 131072 },
    ],
  };
  assert.deepEqual(parseModelList(body), [
    { id: "a", contextWindow: 262144 },
    { id: "b", contextWindow: 32768 },
    { id: "c", contextWindow: 40960 },
    { id: "d", contextWindow: 4096 },
    { id: "e" },
    { id: "f", contextWindow: 131072 },
  ]);
});

test("extracts mlx-serve's live context limit instead of the model maximum", () => {
  const body = {
    object: "list",
    data: [{
      id: "model",
      owned_by: "mlx-serve",
      context_length: 153600,
      max_model_len: 153600,
      meta: { model_max_tokens: 262144 },
    }],
  };
  assert.deepEqual(parseModelList(body), [{ id: "model", contextWindow: 153600 }]);
});

test("tolerates garbage", () => {
  assert.deepEqual(parseModelList(null), []);
  assert.deepEqual(parseModelList({ data: "nope" }), []);
  assert.deepEqual(parseModelList({ data: [{ id: 42 }, {}] }), []);
});

test("nativeModelsUrl derives LM Studio's /api/v0/models from a /v1 baseUrl", () => {
  assert.equal(nativeModelsUrl("http://localhost:1234/v1"), "http://localhost:1234/api/v0/models");
  assert.equal(nativeModelsUrl("http://localhost:1234/v1/"), "http://localhost:1234/api/v0/models");
  assert.equal(nativeModelsUrl("https://org.internal/llm"), null);
});

test("mergeContextWindows fills gaps by id without overwriting", () => {
  const models = [{ id: "a" }, { id: "b", contextWindow: 1000 }, { id: "c" }];
  const extra = [
    { id: "a", contextWindow: 262144 },
    { id: "b", contextWindow: 5 },
  ];
  assert.deepEqual(mergeContextWindows(models, extra), [
    { id: "a", contextWindow: 262144 },
    { id: "b", contextWindow: 1000 },
    { id: "c" },
  ]);
});
