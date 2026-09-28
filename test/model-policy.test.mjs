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
