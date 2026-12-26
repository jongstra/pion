import { test } from "node:test";
import assert from "node:assert/strict";
import { discoverModels, mergeModelLimits, modelEntry, nativeModelsUrl, parseModelList } from "../lib/provider-models.mjs";

test("either listing can exclude an embedding or reranking model, unknown types remain usable", () => {
  const models = parseModelList({ data: [
    { id: 'vectors', type: 'embedding' }, { id: 'scores', type: 'reranker' }, { id: 'native' },
    { id: 'chat', type: 'llm' }, { id: 'custom', type: 'new-type' },
  ] });
  const native = parseModelList({ data: [{ id: 'native', type: 'embeddings' }, { id: 'vectors', type: 'llm' }] });
  assert.deepEqual(mergeModelLimits(models, native), [{ id: 'chat', vision: false }, { id: 'custom' }]);
  assert.deepEqual(mergeModelLimits(models, []), [{ id: 'native' }, { id: 'chat', vision: false }, { id: 'custom' }]);
});

test("vision needs explicit image input metadata or an exact per-provider override", () => {
  const endpoint = { id: "omlx", baseUrl: "http://localhost/v1" };
  const data = [
    { id: "a", model_type: "vlm" }, { id: "b", type: "vlm" }, { id: "c", capabilities: { vision: true } },
    { id: "d", supports_vision: true }, { id: "e", input_modalities: ["text", "image"] },
    { id: "f", architecture: { input_modalities: ["image"] } }, { id: "native" },
    { id: "Vision-XL" }, { id: "org/picture", model_type: "llm" }, { id: "guess", supports_vision: "true" },
    { id: "output", output_modalities: ["image"] }, { id: "malformed", input_modalities: ["image", 1] },
    { id: "contradiction", model_type: "vlm", capabilities: { vision: false } },
    { id: "primary", input_modalities: ["text"] }, { id: "secondary", model_type: "vlm" },
    { id: "vectors", model_type: "embedding", supports_vision: true },
  ];
  const models = mergeModelLimits(parseModelList({ data }), parseModelList({ data: [
    { id: "native", type: "vlm" }, { id: "not-listed", type: "vlm" },
    { id: "primary", type: "vlm" }, { id: "secondary", type: "llm" },
  ] }));
  /** @param {import("../lib/endpoints.mjs").Vision} [vision] */
  const enabled = vision => models.filter(m => modelEntry(m, { ...endpoint, vision }).input.includes("image")).map(m => m.id);
  assert.deepEqual(enabled(), ["a", "b", "c", "d", "e", "f", "native"]);
  assert.deepEqual(enabled("auto"), enabled());
  assert.deepEqual(enabled("off"), []);
  assert.deepEqual(enabled(["Vision-XL", "org/picture", "vectors", "not-listed"]), ["Vision-XL", "org/picture"]);
  assert.deepEqual(enabled(["*", "vision-xl", "org/*"]), []);
});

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

test("only explicit, positive output limits count, independently of context size", () => {
  const data = [
    { id: "flat", context_length: 131072, max_completion_tokens: 16384 },
    { id: "output", max_output_tokens: 32768 },
    { id: "routed", max_completion_tokens: 65536, top_provider: { max_completion_tokens: 8192 } },
    { id: "unknown", max_tokens: 4096, max_completion_tokens: 0, max_output_tokens: "512" },
    { id: "invalid", max_completion_tokens: -1, max_output_tokens: 1.5 },
  ];
  assert.deepEqual(parseModelList({ data }), [
    { id: "flat", contextWindow: 131072, maxTokens: 16384 },
    { id: "output", maxTokens: 32768 },
    { id: "routed", maxTokens: 8192 },
    { id: "unknown" }, { id: "invalid" },
  ]);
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

test("discovery probes LM Studio aliases but skips the native API on known non-LM servers", async t => {
  const original = globalThis.fetch, saved = process.env.PION_LMS_PROVIDER;
  t.after(() => {
    globalThis.fetch = original;
    if (saved === undefined) delete process.env.PION_LMS_PROVIDER;
    else process.env.PION_LMS_PROVIDER = saved;
  });
  delete process.env.PION_LMS_PROVIDER;
  const baseUrl = "https://models.example/v1";
  const primary = baseUrl + "/models", native = "https://models.example/api/v0/models";
  /** @type {string[]} */
  const requests = [];
  globalThis.fetch = async url => {
    requests.push(String(url));
    return Response.json({ data: String(url) === primary
      ? [{ id: "m", max_output_tokens: 512 }, { id: "e", type: "embedding" }]
      : [{ id: "m", loaded_context_length: 4096 }] });
  };
  for (const id of ["omlx", "oMLX", "Unsloth"]) {
    assert.deepEqual((await discoverModels({ id, baseUrl })).models, [{ id: "m", maxTokens: 512 }]);
    assert.deepEqual(requests.splice(0), [primary]);
  }
  process.env.PION_LMS_PROVIDER = "omlx";
  for (const id of ["lmstudio", "other", "omlx-alias", "omlx"]) {
    assert.deepEqual((await discoverModels({ id, baseUrl })).models, [{ id: "m", maxTokens: 512, contextWindow: 4096 }]);
    assert.deepEqual(requests.splice(0), [primary, native]);
    assert.deepEqual((await discoverModels({ id, baseUrl, lmStudioMetadata: false })).models, [{ id: "m", maxTokens: 512 }]);
    assert.deepEqual(requests.splice(0), [primary], "an explicit opt-out wins even for PION_LMS_PROVIDER");
  }
});

test("discovery cancels pending metadata when the primary list fails or is empty", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  for (const { primary, code } of [
    { primary: new Response(null, { status: 401 }), code: "refused" },
    { primary: Response.json({ data: [] }), code: "empty" },
  ]) {
    let cancelled = false;
    globalThis.fetch = async (url, options) => {
      if (String(url).endsWith("/v1/models")) return primary;
      const onAbort = () => { cancelled = true; };
      options?.signal?.addEventListener("abort", onAbort);
      await new Promise(resolve => setImmediate(resolve));
      options?.signal?.removeEventListener("abort", onAbort);
      return Response.json({ data: [] });
    };
    const result = await discoverModels({ id: "lmstudio", baseUrl: "https://models.example/v1" });
    assert.equal(result.code, code);
    assert.ok(cancelled, code);
  }
});

test("native metadata fills gaps by ID and the lower output limit wins", () => {
  const models = [{ id: "a", maxTokens: 32 }, { id: "b", contextWindow: 1000 }, { id: "c" }, { id: "d", maxTokens: 256 }];
  const extra = [
    { id: "a", contextWindow: 262144, maxTokens: 512 },
    { id: "b", contextWindow: 5, maxTokens: 128 },
    { id: "d", maxTokens: 64 },
    { id: "unlisted", contextWindow: 7 },
  ];
  assert.deepEqual(mergeModelLimits(models, extra), [
    { id: "a", contextWindow: 262144, maxTokens: 32 },
    { id: "b", contextWindow: 1000, maxTokens: 128 },
    { id: "c" },
    { id: "d", maxTokens: 64 },
  ]);
});
