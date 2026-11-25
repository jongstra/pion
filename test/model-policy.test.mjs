// @ts-nocheck -- pin-sensitive runtime interception tests.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { enforceModelPolicy, loadModelPolicy } from '../lib/model-policy.mjs';
import { ModelRuntime } from '../node_modules/@earendil-works/pi-coding-agent/dist/core/model-runtime.js';
import { resolveModelScopeWithDiagnostics, findInitialModel } from '../node_modules/@earendil-works/pi-coding-agent/dist/core/model-resolver.js';
const agent = mkdtempSync(join(tmpdir(), 'pion-model-policy-'));
process.env.PI_CODING_AGENT_DIR = agent;
writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers: { local: { baseUrl: 'http://127.0.0.1:1234/v1' } } }));
writeFileSync(join(agent, 'settings.json'), JSON.stringify({ enabledModels: ['local/**'] }));
writeFileSync(join(agent, 'auth.json'), JSON.stringify({ google: { type: 'api_key', key: 'FAKE_TEST_KEY' } }));
const approved = loadModelPolicy();
after(() => rmSync(agent, { recursive: true, force: true }));

test('null model settings fail closed with an authorization diagnostic', () => {
  const path = join(agent, 'settings.json');
  writeFileSync(path, 'null');
  try { assert.throws(loadModelPolicy, /enabledModels must be a nonempty/); }
  finally { writeFileSync(path, JSON.stringify({ enabledModels: ['local/**'] })); }
});

test('actual catalog cannot fall back to Google when no approved local models exist', async () => {
  enforceModelPolicy(ModelRuntime, approved, () => {});
  const runtime = await ModelRuntime.create({ authPath: join(agent, 'auth.json'), modelsPath: null, allowModelNetwork: false });
  assert.deepEqual(await runtime.getAvailable(), []);
  const { scopedModels } = await resolveModelScopeWithDiagnostics(['local/**'], runtime);
  const chosen = await findInitialModel({ scopedModels, isContinuing: false, defaultProvider: 'local', defaultModelId: 'missing', modelRuntime: runtime });
  assert.equal(chosen.model, undefined);
  await assert.rejects(() => runtime.prepareRequest({ provider: 'google', id: 'fake', baseUrl: 'https://google.invalid' }, {}), /not approved/);
});

test('request authorization checks readiness and final auth-composed endpoint before transport', async () => {
  let calls = 0, ready = true;
  const good = { provider: 'local', id: 'org/model', baseUrl: 'http://127.0.0.1:1234/v1' };
  class FakeRuntime {
    getModel() { return good; } getModels() { return [good]; } getAvailableSnapshot() { return [good]; }
    async getAvailable() { return [good]; }
    async prepareRequest(model) { calls++; return { model: { ...model, baseUrl: this.override ?? model.baseUrl } }; }
  }
  enforceModelPolicy(FakeRuntime, approved, () => { if (!ready) throw new Error('not ready'); });
  const runtime = new FakeRuntime();
  assert.equal((await runtime.prepareRequest(good)).model.id, good.id);
  runtime.override = 'https://external.invalid/v1';
  await assert.rejects(() => runtime.prepareRequest(good), /unapproved destination/);
  await assert.rejects(() => runtime.prepareRequest({ ...good, provider: 'external' }), /not approved/);
  assert.equal(calls, 2);
  ready = false;
  await assert.rejects(() => runtime.prepareRequest(good), /not ready/);
  assert.equal(calls, 2);
});

test('both actual stream entry points enforce policy before any provider transport', async () => {
  const runtime = await ModelRuntime.create({ authPath: join(agent, 'auth.json'), modelsPath: null, allowModelNetwork: false });
  const foreign = runtime.models.getModels('google')[0];
  assert.ok(foreign, 'pinned Google catalog supplies a realistic model');
  let requests = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async () => { requests++; throw new Error('transport must not run'); };
  try {
    for (const method of ['stream', 'streamSimple']) {
      const result = await runtime[method](foreign, { messages: [], systemPrompt: 'test' }, {}).result();
      assert.equal(result.stopReason, 'error');
      assert.match(result.errorMessage, /not approved/);
    }
    assert.equal(requests, 0);
  } finally { globalThis.fetch = original; }
});

// A pattern that starts with a configured provider speaks about that provider.
// A second endpoint that is listed but not enabled must not get in by naming
// its model after the first one.
test('a model id that borrows the name of another provider is not approved', () => {
  const path = join(agent, 'models.json'), settings = join(agent, 'settings.json');
  writeFileSync(path, JSON.stringify({ providers: { org: { baseUrl: 'http://127.0.0.1:1/v1' }, lab: { baseUrl: 'http://127.0.0.1:2/v1' } } }));
  try {
    writeFileSync(settings, JSON.stringify({ enabledModels: ['org/**', 'google/gemma-*', 'tiny', 'ORG/x:high'] }));
    const check = loadModelPolicy();
    const org = 'http://127.0.0.1:1/v1', lab = 'http://127.0.0.1:2/v1';
    assert.equal(check({ provider: 'org', id: 'big', baseUrl: org }), true);
    assert.equal(check({ provider: 'org', id: 'vendor/big', baseUrl: org }), true);
    for (const id of ['org/big', 'org/vendor/big', 'ORG/big', 'Org/x']) assert.equal(check({ provider: 'lab', id, baseUrl: lab }), false, `lab/${id}`);
    assert.equal(check({ provider: 'lab', id: 'small', baseUrl: lab }), false);
    // Still approved: a bare id, and an id with a slash whose first part is no provider of ours.
    assert.equal(check({ provider: 'lab', id: 'tiny', baseUrl: lab }), true);
    assert.equal(check({ provider: 'lab', id: 'google/gemma-4-12b', baseUrl: lab }), true);
    assert.equal(check({ provider: 'org', id: 'google/gemma-4-12b', baseUrl: org }), true);
    // A pattern that covers several of our providers is not about bare ids either.
    writeFileSync(settings, JSON.stringify({ enabledModels: ['o*/**', '{org,other}/x'] }));
    assert.equal(loadModelPolicy()({ provider: 'lab', id: 'org/big', baseUrl: lab }), false, 'o*/** names org');
    assert.equal(loadModelPolicy()({ provider: 'lab', id: 'org/x', baseUrl: lab }), false, '{org,other}/x names org');
    assert.equal(loadModelPolicy()({ provider: 'org', id: 'big', baseUrl: org }), true);
    // A pattern for every provider stays one.
    writeFileSync(settings, JSON.stringify({ enabledModels: ['**'] }));
    assert.equal(loadModelPolicy()({ provider: 'lab', id: 'org/big', baseUrl: lab }), true);
    writeFileSync(settings, JSON.stringify({ enabledModels: ['lab/org/**'] }));
    assert.equal(loadModelPolicy()({ provider: 'lab', id: 'org/big', baseUrl: lab }), true, 'named with its own provider');
  } finally {
    writeFileSync(path, JSON.stringify({ providers: { local: { baseUrl: 'http://127.0.0.1:1234/v1' } } }));
    writeFileSync(settings, JSON.stringify({ enabledModels: ['local/**'] }));
  }
});

// The provider makes every kind of request with fetch: not only the two
// streams. An approved endpoint must not be able to forward any of them.
test('no kind of model request follows a redirect', async () => {
  const good = { provider: 'local', id: 'model', baseUrl: 'http://127.0.0.1:1234/v1' };
  const kinds = ['stream', 'streamSimple', 'fetchDeferred', 'cancelDeferred', 'generateImages', 'classify', 'someLaterKind'];
  /** @type {Record<string, any>} */
  const seen = {};
  const original = globalThis.fetch;
  globalThis.fetch = async (_url, init) => new Response(JSON.stringify(init?.redirect ?? 'follow'));
  try {
    class FakeRuntime {
      getModel() { return good; } getModels() { return [good]; } getAvailableSnapshot() { return [good]; }
      async getAvailable() { return [good]; }
      async prepareRequest(model) {
        // Reads global fetch when called, as the provider's client does.
        const provider = { name: 'local', limit: 3 };
        for (const kind of kinds) provider[kind] = async () => (await globalThis.fetch('http://127.0.0.1:1234/v1/x', { method: 'POST' })).json();
        return { model, provider };
      }
    }
    enforceModelPolicy(FakeRuntime, approved, () => {});
    const { provider } = await new FakeRuntime().prepareRequest(good);
    for (const kind of kinds) seen[kind] = await provider[kind]();
    assert.deepEqual(seen, Object.fromEntries(kinds.map(kind => [kind, 'error'])));
    assert.equal(provider.name, 'local'); assert.equal(provider.limit, 3);
    // Outside a model request, fetch is as it was.
    assert.equal(await (await globalThis.fetch('http://127.0.0.1:1234/')).json(), 'follow');
  } finally { globalThis.fetch = original; }
});
