// @ts-nocheck: drives pi's untyped internals (loaded extensions, editor state,
// provider wrappers). The value is in the runtime assertions against the pinned
// pi, not in static types.
//
// Model endpoints, discovery and /doctor in the real pi loader (see extension-fixture.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PKG_ROOT, cwd, agentDir, discoverAndLoadExtensions, ext, sessionStart } from "./extension-fixture.mjs";
import { noLocalServer } from "./home-fixture.mjs";

test("the TUI times only silent model waits and detaches the listener after the first output", t => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const handlers = ext("provider.ts").handlers;
  const messages = [];
  const ctx = { mode: "tui", ui: { setWorkingMessage: text => messages.push(text) } };
  const emit = (type, event = {}) => {
    for (const handle of [...(handlers.get(type) ?? [])]) handle({ type, ...event }, ctx);
  };
  const begin = () => emit("turn_start", { timestamp: Date.now() });
  const update = (type, delta) => emit("message_update", { assistantMessageEvent: { type, ...(delta !== undefined && { delta }) } });
  begin();
  t.mock.timers.tick(4000);
  update("text_delta", "fast");
  assert.deepEqual(messages, []);
  for (const first of ["text_delta", "thinking_delta", "toolcall_start"]) {
    begin();
    update("start");
    update("text_start");
    update("text_delta", "");
    t.mock.timers.tick(5000);
    assert.equal(messages.at(-1), "Waiting for model · 5s");
    t.mock.timers.tick(56000);
    assert.equal(messages.at(-1), "Waiting for model · 1m 1s");
    update(first, "ok");
    assert.equal(messages.at(-1), undefined);
    assert.ok(!handlers.has("message_update"));
    messages.length = 0;
  }
  for (const event of ["agent_end", "turn_end", "session_shutdown"]) {
    begin();
    t.mock.timers.tick(5000);
    emit(event);
    assert.equal(messages.at(-1), undefined);
    messages.length = 0;
    assert.ok(!handlers.has("message_update"));
  }
  for (const mode of ["rpc", "print", "json"]) {
    ctx.mode = mode;
    begin();
    t.mock.timers.tick(10000);
    assert.deepEqual(messages, []);
    assert.ok(!handlers.has("message_update"));
  }
});

test("provider: a fresh session names the actual fallback and the picker's save shortcut", async t => {
  const settings = join(agentDir, "settings.json"), keys = join(agentDir, "keybindings.json");
  t.after(() => { rmSync(settings, { force: true }); rmSync(keys, { force: true }); });
  writeFileSync(settings, JSON.stringify({ defaultProvider: "old", defaultModel: "org/q:6" }));
  const notices = [];
  const ui = { notify: (text, level) => notices.push({ text, level }) };
  const start = (model, reason = "startup", previous) => sessionStart(ext("provider.ts"), ui, {
    hasUI: true, model, sessionManager: { buildSessionProjection: () =>
      ({ messages: previous ? [{ role: "user" }] : [], model: previous }) },
  }, reason);
  const fallback = { provider: "other", id: "org/q:6" };
  const { diagnostics } = await import("../lib/doctor.mjs");
  await start(fallback, "resume", { provider: "old", modelId: "org/q:6" });
  assert.match((await diagnostics(cwd, { model: fallback })).fallbackReason, /could not restore old\/org\/q:6.*models.json/);
  await start(fallback, "startup", { provider: "other", modelId: "org/q:6" });
  assert.deepEqual(notices, []);
  assert.match((await diagnostics(cwd, { model: fallback })).selectionReason, /restored the model/);
  await start(fallback);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].level, "warning");
  assert.match(notices[0].text, /old\/org\/q:6.*other\/org\/q:6.*\/model.*Ctrl\+S/s);
  assert.match(notices[0].text, /default provider was missing from models\.json/);
  assert.match((await diagnostics(cwd, { model: fallback })).fallbackReason, /models.json/);
  writeFileSync(keys, JSON.stringify({ "app.models.save": "ctrl+y" }));
  const { Agent } = await import("@earendil-works/pi-agent-core");
  await start(new Agent({ streamFn: () => {} }).state.model, "new");
  assert.match(notices.at(-1).text, /No model is available.*\/doctor.*Ctrl\+Y/s);
  const empty = await diagnostics(cwd, { model: undefined });
  assert.equal(empty.fallbackReason, undefined);
  assert.match(empty.selectionReason, /models.json/);
});

async function modelServer(t, respond) {
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    respond(req.url, res);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test("print recovery restores only terminal overflows or length stops and leaves successful retries alone", async () => {
  const [settle] = ext("provider.ts").handlers.get("agent_before_settle");
  const text = { type: "text", text: "partial" };
  const reply = { type: "message", id: "a", message: { role: "assistant", stopReason: "length",
    content: [{ type: "thinking", thinking: "private" }, text] } };
  const omission = { type: "context_edit", targetId: "a", replacement: null };
  const finish = (mode, ...entries) => settle({
    entries: [], context: { contextEntries: entries.map(sourceEntry => ({ sourceEntry })) },
  }, { mode });
  assert.deepEqual(await finish("print", reply, omission), { entries: [{ ...omission, replacement: { content: [text] } }] });
  for (const mode of ["tui", "rpc", "json"]) assert.equal(await finish(mode, reply, omission), undefined);
  assert.equal(await finish("print", reply, omission, { type: "message", id: "b" }), undefined);
  assert.equal(await finish("print", reply, { ...omission, targetId: "other" }), undefined);
  assert.equal(await finish("print", { ...reply, message: { ...reply.message, stopReason: "error" } }, omission), undefined);
  const overflow = { ...reply, message: { ...reply.message, stopReason: "error", errorMessage: "maximum context length exceeded" } };
  assert.deepEqual(await finish("print", overflow, omission), { entries: [{ ...omission, replacement: { content: [text] } }] });
  assert.equal(await finish("print", overflow, omission, { ...reply, id: "b" }), undefined);
});

// Registration has broken silently on pi upgrades. Check what actually
// reached the registry, including endpoints with no context metadata.
test("provider registers discovered models, fallback windows and explicit limits", { skip: await noLocalServer() }, async t => {
  const { DEFAULT_CONTEXT_WINDOW } = await import("../lib/endpoints.mjs");
  const requests = [];
  const base = await modelServer(t, (url, res) => {
    requests.push(url);
    if (url === "/v1/models") res.end(JSON.stringify({ data: [
      { id: "test/model-a", context_length: 4242 },
      { id: "small-output", max_output_tokens: 8192 },
      { id: "large-output", max_completion_tokens: 500000 },
    ] }));
    else if (url === "/api/v0/models") res.end(JSON.stringify({ data: [{ id: "large-output", type: "vlm", loaded_context_length: 65536 }] }));
    else if (url === "/bare/v1/models") res.end(JSON.stringify({ data: [{ id: "nameless/model" }] }));
    else if (url === "/known/v1/models") res.end(JSON.stringify({ data: [{ id: "nameless/model", model_type: "vlm" }] }));
    else { res.writeHead(404); res.end("{}"); } // No optional LM Studio metadata.
  });
  const baseUrl = base + "/v1";
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: {
    stub: { baseUrl }, capped: { baseUrl, maxTokens: 100000 }, bare: { baseUrl: base + "/bare/v1" },
    custom: { baseUrl, lmStudioMetadata: false },
    omlx: { baseUrl: base + "/known/v1" }, unsloth: { baseUrl: base + "/known/v1", vision: "off" },
  } }));
  writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ stub: { type: "api_key", key: "k" } }));
  const fresh = await discoverAndLoadExtensions([PKG_ROOT], cwd, agentDir);
  assert.deepEqual(fresh.errors, []);
  const registered = name => fresh.runtime.pendingProviderRegistrations.find(r => r.name === name)?.config;
  const model = (name, id) => registered(name)?.models.find(m => m.id === id);
  assert.equal(registered("stub")?.baseUrl, baseUrl);
  const discovered = model("stub", "test/model-a");
  assert.equal(discovered?.contextWindow, 4242);
  // Pi fits each reply into the remaining window. Keep the configured ceiling.
  assert.equal(discovered.maxTokens, 250000);
  assert.equal(model("stub", "large-output")?.maxTokens, 250000);
  assert.equal(model("stub", "large-output")?.contextWindow, 65536);
  assert.equal(model("custom", "large-output")?.contextWindow, DEFAULT_CONTEXT_WINDOW);
  assert.equal(model("custom", "test/model-a")?.contextWindow, 4242);
  assert.equal(requests.filter(url => url === "/api/v0/models").length, 2, "only stub and capped ask for metadata");
  assert.equal(model("stub", "small-output")?.maxTokens, 8192);
  assert.equal(model("capped", "small-output")?.maxTokens, 100000, "an explicit setting overrides discovery");
  assert.equal(model("bare", "nameless/model")?.maxTokens, 250000);
  assert.equal(model("capped", "test/model-a")?.maxTokens, 100000);
  assert.equal(model("bare", "nameless/model")?.contextWindow, DEFAULT_CONTEXT_WINDOW);
  assert.deepEqual(requests.filter(url => url.startsWith("/known/")), ["/known/v1/models", "/known/v1/models"]);
  assert.deepEqual(model("omlx", "nameless/model").input, ["text", "image"]);
  assert.deepEqual(model("unsloth", "nameless/model").input, ["text"]);
  assert.deepEqual(model("bare", "nameless/model").input, ["text"]);
  assert.deepEqual(model("stub", "large-output").input, ["text", "image"]);
  assert.deepEqual(model("custom", "large-output").input, ["text"]);
  assert.deepEqual(model("unsloth", "nameless/model").samplingParams, { enable_tools: false });
});

test('provider diagnostics distinguish authentication, empty, malformed, unreachable and available endpoints', { skip: await noLocalServer() }, async t => {
  const { providerState } = await import('../lib/provider-state.mjs');
  const base = await modelServer(t, (url, res) => {
    const provider = url.split('/')[1];
    if (url.includes('/api/')) { res.writeHead(401); res.end('optional metadata unavailable'); }
    else if (provider === 'unauthorized' || provider === 'forbidden') { res.writeHead(provider === 'unauthorized' ? 401 : 403); res.end('RESPONSE_SECRET'); }
    else if (provider === 'embeddings') res.end(JSON.stringify({ data: [{ id: 'vectors', type: 'embeddings' }] }));
    else if (provider === 'invalid') res.end('RESPONSE_SECRET');
    else if (provider === 'wrongshape') res.end('{"unexpected":true}');
    else if (provider === 'failed') { res.writeHead(503); res.end('{}'); }
    else if (provider === 'timeout') setTimeout(() => res.end('{"data":[{"id":"late"}]}'), 600);
    else res.end(JSON.stringify({ data: provider === 'available' ? [{ id: 'model' }] : [] }));
  });
  const expected = {
    available: 'available', empty: 'no models returned', embeddings: 'no chat models returned', unauthorized: 'authentication rejected (HTTP 401)',
    forbidden: 'authentication rejected (HTTP 403)', invalid: 'invalid model list', wrongshape: 'invalid model list',
    failed: 'discovery failed (HTTP 503)', timeout: 'discovery timed out', unreachable: 'endpoint unreachable',
  };
  try {
    const providers = Object.fromEntries(Object.keys(expected).map(id => [id, {
      baseUrl: id === 'unreachable' ? 'http://127.0.0.1:1/v1' : `${base}/${id}/v1`,
      ...(id === 'timeout' && { discoveryTimeoutMs: 100 }),
    }]));
    writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers }));
    const loaded = await discoverAndLoadExtensions([join(PKG_ROOT, 'extensions/provider.ts'), join(PKG_ROOT, 'extensions/doctor.ts')], cwd, agentDir);
    assert.deepEqual(loaded.errors, []);
    for (const [id, status] of Object.entries(expected)) {
      const actual = providerState.endpoints.get(id);
      assert.equal(actual.status, status, id);
      assert.equal(actual.models, id === 'available' ? 1 : 0, id);
      assert.ok(Number.isInteger(actual.elapsedMs) && actual.elapsedMs >= 0, id);
      if (id !== 'available') assert.match(actual.action, /restart Pion/);
    }
    const provider = loaded.extensions.find(e => e.path.endsWith('provider.ts'));
    const doctor = loaded.extensions.find(e => e.path.endsWith('doctor.ts')).commands.get('doctor');
    loaded.runtime.getActiveTools = () => [];
    let output;
    const ctx = { cwd, hasUI: true, ui: { notify: text => output = text }, model: { provider: 'available', id: 'model' },
      sessionManager: { buildSessionProjection: () => ({ messages: [] }) }, modelRegistry: { find: () => undefined } };
    const save = (defaultProvider, defaultModel) =>
      writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider, defaultModel }));
    const report = async () => {
      await doctor.handler('--json', ctx);
      assert.doesNotMatch(output, /RESPONSE_SECRET/);
      return JSON.parse(output);
    };
    save('unauthorized', 'org/old');
    await sessionStart(provider, ctx.ui, ctx);
    assert.match(output, /Using available\/model.*authentication rejected \(HTTP 401\)/s);
    assert.doesNotMatch(output, /RESPONSE_SECRET/);
    assert.match((await report()).fallbackReason, /authentication rejected \(HTTP 401\)/);
    assert.ok((await report()).endpoints.every(e => Number.isInteger(e.discovery.elapsedMs)));
    save('available', 'org/old');
    assert.match((await report()).selectionReason, /saved default changed/);
    await sessionStart(provider, ctx.ui, ctx);
    await doctor.handler('', ctx);
    assert.match(output, /Default model: available\/org\/old\nActive model: available\/model\nFallback reason: .*exact default model ID/);
    for (const id of ['another', 'model']) {
      ctx.model = { provider: 'available', id };
      for (const select of provider.handlers.get('model_select')) await select({ source: 'set', model: ctx.model }, ctx);
      assert.match((await report()).selectionReason, /changed during this session/);
    }
    save('available', 'model');
    assert.equal((await report()).fallbackReason, undefined);
    ctx.model = { provider: 'other', id: 'm' };
    await sessionStart(provider, ctx.ui, ctx);
    assert.match((await report()).fallbackReason, /enabledModels/);
  } finally {
    rmSync(join(agentDir, 'settings.json'), { force: true });
  }
});
