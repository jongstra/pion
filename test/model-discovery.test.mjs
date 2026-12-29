import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { noLocalServer, tempFolder } from './home-fixture.mjs';
import { startDiscovery, discoverProviders } from '../lib/model-discovery.mjs';
import { providerState } from '../lib/provider-state.mjs';

const skip = await noLocalServer();

/** @param {import('node:test').TestContext} t */
async function fixture(t) {
  const agent = tempFolder('pion-models-');
  const env = process.env;
  process.env = { ...env };
  for (const name of Object.keys(env)) if (/^(http|https|all)_proxy$/i.test(name)) delete process.env[name];
  /** @type {string[]} */
  const calls = [];
  const server = createServer((req, res) => {
    calls.push(`${req.url} ${req.headers.authorization}`);
    if (req.url?.startsWith('/wait/')) return;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: 'm' + calls.length }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    process.env = env;
    delete providerState.takeDiscovery;
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const key = (/** @type {string} */ value) =>
    writeFileSync(join(agent, 'auth.json'), JSON.stringify({ fixture: { type: 'api_key', key: value } }));
  const endpoint = { id: 'fixture', baseUrl: base + '/v1', lmStudioMetadata: false };
  key('old');
  return { agent, endpoint, base, key, server, calls };
}

test('discovery starts before the provider loads, obeys --only-provider, and is consumed once', { skip, timeout: 15000 }, async t => {
  const { agent, endpoint, base, calls, server } = await fixture(t);
  const first = once(server, 'request');
  startDiscovery({ agent, settings: {}, endpoints: [
    { ...endpoint, id: 'unused', baseUrl: base + '/unused' }, endpoint,
  ] }, 'fixture');
  await first;
  assert.deepEqual(calls, ['/v1/models Bearer old']);
  const listed = await discoverProviders(agent, [{ ...endpoint }]);
  assert.equal(listed.results[0].models[0].id, 'm1');
  assert.equal(providerState.takeDiscovery, undefined);
  assert.equal((await discoverProviders(agent, [endpoint])).results[0].models[0].id, 'm2');
  assert.equal(calls.length, 2, 'a reload makes a new request');
});

test('a provider or key change invalidates a pending model list', { skip, timeout: 15000 }, async t => {
  const { agent, endpoint, key, server, calls, base } = await fixture(t);
  for (const change of ['credential', 'url']) {
    key('old');
    const first = once(server, 'request');
    startDiscovery({ agent, settings: {}, endpoints: [endpoint] });
    await first;
    const current = { ...endpoint };
    if (change === 'credential') key('updated');
    else current.baseUrl = base + '/other';
    const listed = await discoverProviders(agent, [current]);
    assert.equal(listed.results[0].models[0].id, change === 'credential' ? 'm2' : 'm4');
  }
  assert.deepEqual(calls, ['/v1/models Bearer old', '/v1/models Bearer updated', '/v1/models Bearer old', '/other/models Bearer old']);
});

test('a timed-out provider does not get a second discovery window or hide healthy models', { skip, timeout: 15000 }, async t => {
  const { agent, endpoint, base, calls } = await fixture(t);
  const endpoints = [{ ...endpoint, id: 'slow', baseUrl: base + '/wait', discoveryTimeoutMs: 300 }, endpoint];
  startDiscovery({ agent, settings: {}, endpoints });
  const { results, ms } = await discoverProviders(agent, endpoints);
  assert.equal(results[0].status, 'discovery timed out');
  assert.equal(results[1].models.length, 1);
  assert.ok(results[0].elapsedMs >= 200 && results[0].elapsedMs <= ms);
  assert.ok(results.every(r => Number.isInteger(r.elapsedMs) && r.elapsedMs >= 0));
  assert.equal(calls.length, 2);
});

test('proxies and command-backed credentials wait for the provider extension', { skip }, async t => {
  const { agent, endpoint, key, calls } = await fixture(t);
  const config = { agent, endpoints: [endpoint], settings: {} };
  startDiscovery({ ...config, settings: { httpProxy: 'http://127.0.0.1:1' } });
  assert.equal(providerState.takeDiscovery, undefined);
  process.env.https_proxy = 'http://127.0.0.1:1';
  startDiscovery(config);
  assert.equal(providerState.takeDiscovery, undefined);
  delete process.env.https_proxy;
  const marker = join(agent, 'command-ran');
  key(`!touch '${marker}'; printf from-command`);
  startDiscovery(config);
  assert.equal(providerState.takeDiscovery, undefined);
  assert.equal(existsSync(marker), false);
  await discoverProviders(agent, [endpoint]);
  assert.deepEqual(calls, ['/v1/models Bearer from-command']);
  assert.equal(existsSync(marker), true);
});
