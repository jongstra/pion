// @ts-nocheck -- pin-sensitive runtime interception tests.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { enforceModelPolicy, loadModelPolicy } from '../lib/model-policy.mjs';
import { modelRules, singleModelRule } from '../lib/pi-models.mjs';
import { ModelRuntime } from '../node_modules/@earendil-works/pi-coding-agent/dist/core/model-runtime.js';
import { resolveModelScopeFromModels, resolveModelScopeWithDiagnostics, findInitialModel } from '../node_modules/@earendil-works/pi-coding-agent/dist/core/model-resolver.js';
const agent = mkdtempSync(join(tmpdir(), 'pion-model-policy-'));
process.env.PI_CODING_AGENT_DIR = agent;
writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers: { local: { baseUrl: 'http://127.0.0.1:1234/v1' } } }));
writeFileSync(join(agent, 'settings.json'), JSON.stringify({ enabledModels: ['local/**'] }));
writeFileSync(join(agent, 'auth.json'), JSON.stringify({ google: { type: 'api_key', key: 'FAKE_TEST_KEY' } }));
const approved = loadModelPolicy();
after(() => rmSync(agent, { recursive: true, force: true }));

test('provider and exact model restrictions intersect saved approvals at both request checks', async () => {
  const config = join(agent, 'models.json'), settings = join(agent, 'settings.json');
  const saved = [readFileSync(config), readFileSync(settings)];
  const first = { provider: 'one', id: 'm', baseUrl: 'http://localhost:1/v1' };
  const other = { provider: 'two', id: 'm', baseUrl: 'http://localhost:2/v1' };
  const similar = { ...first, id: 'm-large' };
  try {
    writeFileSync(config, JSON.stringify({ providers: { one: { baseUrl: first.baseUrl }, two: { baseUrl: other.baseUrl } } }));
    writeFileSync(settings, JSON.stringify({ enabledModels: ['one/**', 'two/**'] }));
    process.env.PION_ONLY_PROVIDER = 'one';
    process.env.PION_ONLY_MODEL = 'm';
    class Fake {
      getModels() { return [first, similar, other]; }
      getModel() { return other; }
      getAvailableSnapshot() { return [first, similar, other]; }
      async getAvailable() { return [first, similar, other]; }
      async prepareRequest() { return { model: other }; }
    }
    enforceModelPolicy(Fake, loadModelPolicy(), () => {});
    writeFileSync(settings, JSON.stringify({ enabledModels: ['two/**'] }));
    assert.ok(!loadModelPolicy()([first, other])(first));
    delete process.env.PION_ONLY_PROVIDER;
    delete process.env.PION_ONLY_MODEL;
    const runtime = new Fake();
    assert.deepEqual(await runtime.getAvailable(), [first]);
    assert.deepEqual(runtime.getAvailableSnapshot(), [first]);
    assert.deepEqual(runtime.getModels(), [first]);
    assert.equal(runtime.getModel(), undefined);
    await assert.rejects(() => runtime.prepareRequest(similar), /not approved/);
    await assert.rejects(() => runtime.prepareRequest(other), /not approved/);
    await assert.rejects(() => runtime.prepareRequest(first), /unapproved destination/);
  } finally {
    delete process.env.PION_ONLY_PROVIDER;
    delete process.env.PION_ONLY_MODEL;
    writeFileSync(config, saved[0]);
    writeFileSync(settings, saved[1]);
  }
});

test('model endpoints reject credentials and query or fragment delimiters, including empty ones', () => {
  const file = join(agent, 'models.json'), saved = readFileSync(file);
  try {
    for (const baseUrl of ['https://me:pw@host/v1', 'https://host/v1?', 'https://host/v1#', 'https://host/v1?x=y', 'https://host/v1#test']) {
      writeFileSync(file, JSON.stringify({ providers: { local: { baseUrl } } }));
      assert.throws(loadModelPolicy, /endpoints must be http/);
    }
  } finally { writeFileSync(file, saved); }
});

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

test('new single-model approvals cannot turn into wildcards when a model disappears', () => {
  for (const [id, similar] of [
    ['instruct[1m]', 'instruct1'], ['org/m:high', 'org/m'], ['model*', 'modelB'],
    ['q{1,2}', 'q1'], ['q?', 'q2'], ['*', 'any'],
  ]) {
    const model = { provider: 'local', id };
    const other = { provider: 'local', id: similar };
    const pattern = singleModelRule('local', id);
    const rules = modelRules([pattern], ['local']);
    for (const catalog of [[model, other], [other]]) {
      const expected = catalog.includes(model) ? [model] : [];
      assert.deepEqual(catalog.filter(rules(catalog)), expected, pattern);
      assert.deepEqual(resolveModelScopeFromModels([pattern], catalog).scopedModels.map(s => s.model), expected, pattern);
    }
    assert.ok(!rules([model])({ provider: 'local', id: 'local/' + id }), pattern);
  }
});

test('literal model IDs win over patterns and thinking levels across the picker and requests', async () => {
  const file = join(agent, 'settings.json'), endpoints = join(agent, 'models.json');
  const baseUrl = 'http://127.0.0.1:1234/v1';
  const providers = { local: { baseUrl }, other: { baseUrl: 'http://127.0.0.1:8000/v1' } };
  const catalog = Object.entries(providers).flatMap(([provider, endpoint]) =>
    ['instruct1', 'instructm', 'instruct', 'instruct[1m]', 'instruct:high'].map(id => ({ provider, id, ...endpoint })));
  writeFileSync(endpoints, JSON.stringify({ providers }));
  try {
    for (const pattern of [
      'local/instruct[1m]', 'instruct[1m]', 'local/instruct:high', 'instruct:high',
      'local/instruct:low', 'local/instruct[1m]:high', 'local/instruct?', '*/instruct*:max',
    ]) {
      writeFileSync(file, JSON.stringify({ enabledModels: [pattern] }));
      class Runtime {
        getModels() { return catalog; }
        getAvailableSnapshot() { return this.available; }
        async getAvailable() { return this.available; }
        getModel(provider, id) { return catalog.find(m => m.id === id && m.provider === provider); }
        async prepareRequest(model) { return { model }; }
      }
      enforceModelPolicy(Runtime, loadModelPolicy(), () => {});
      const runtime = new Runtime();
      const expected = resolveModelScopeFromModels([pattern], catalog).scopedModels.map(s => s.model);
      assert.deepEqual(runtime.getModels(), expected, pattern);
      // An availability check may see only a subset. That must never reinterpret the pattern.
      runtime.available = catalog.filter(m => !expected.includes(m));
      assert.deepEqual(runtime.getAvailableSnapshot(), []);
      assert.deepEqual(await runtime.getAvailable('local'), []);
      for (const model of catalog) {
        const allowed = expected.includes(model);
        assert.equal(runtime.getModel(model.provider, model.id), allowed ? model : undefined, pattern);
        if (allowed) assert.equal((await runtime.prepareRequest({ ...model })).model.id, model.id);
        else await assert.rejects(() => runtime.prepareRequest(model), /not approved/);
      }
    }
  } finally {
    writeFileSync(endpoints, JSON.stringify({ providers: { local: { baseUrl } } }));
    writeFileSync(file, JSON.stringify({ enabledModels: ['local/**'] }));
  }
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
  const org = 'http://127.0.0.1:1/v1', lab = 'http://127.0.0.1:2/v1';
  writeFileSync(path, JSON.stringify({ providers: {
    org: { baseUrl: org }, lab: { baseUrl: lab }, 'org[1m]': { baseUrl: org },
    team: { baseUrl: lab }, 'team/org': { baseUrl: org },
  } }));
  try {
    const team = { provider: 'team', id: 'org/x', baseUrl: lab };
    const nested = { provider: 'team/org', id: 'other', baseUrl: org };
    const catalog = [team, nested, { provider: 'org', id: 'big', baseUrl: org },
      ...['org/x', 'org[1m]/x', 'team/org/x'].map(id => ({ provider: 'lab', id, baseUrl: lab }))];
    const policy = (...enabledModels) => {
      writeFileSync(settings, JSON.stringify({ enabledModels }));
      return loadModelPolicy()(catalog);
    };
    for (const pattern of [' org/x ', 'ORG[1m]/x', 'team/org/x', 'org/bi']) {
      assert.deepEqual(catalog.filter(policy(pattern)), [], pattern);
    }
    assert.deepEqual(catalog.filter(policy('team/**')), [team]);
    assert.deepEqual(catalog.filter(policy('team/org/**')), [nested]);
    const check = policy('org/**', 'google/gemma-*', 'tiny', 'ORG/x:high');
    assert.equal(check({ provider: 'org', id: 'big', baseUrl: org }), true);
    assert.equal(check({ provider: 'org', id: 'vendor/big', baseUrl: org }), true);
    for (const id of ['org/big', 'org/vendor/big', 'ORG/big', 'Org/x']) assert.equal(check({ provider: 'lab', id, baseUrl: lab }), false, `lab/${id}`);
    assert.equal(check({ provider: 'lab', id: 'small', baseUrl: lab }), false);
    // Still approved: a bare id, and an id with a slash whose first part is no provider of ours.
    assert.equal(check({ provider: 'lab', id: 'tiny', baseUrl: lab }), true);
    assert.equal(check({ provider: 'lab', id: 'google/gemma-4-12b', baseUrl: lab }), true);
    assert.equal(check({ provider: 'org', id: 'google/gemma-4-12b', baseUrl: org }), true);
    // A pattern that covers several of our providers is not about bare ids either.
    const match = policy('o*/**', '{org,other}/x');
    assert.equal(match({ provider: 'lab', id: 'org/big', baseUrl: lab }), false, 'o*/** names org');
    assert.equal(match({ provider: 'lab', id: 'org/x', baseUrl: lab }), false, '{org,other}/x names org');
    assert.equal(match({ provider: 'org', id: 'big', baseUrl: org }), true);
    // A pattern for every provider stays one.
    assert.equal(policy('**')({ provider: 'lab', id: 'org/big', baseUrl: lab }), true);
    assert.equal(policy('lab/org/**')({ provider: 'lab', id: 'org/big', baseUrl: lab }), true, 'named with its own provider');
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
