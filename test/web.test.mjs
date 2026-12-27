// web_fetch and web_search run in the host process, outside the OS sandbox.
// A wildcard allowance must therefore never reach the user's own machine,
// the local network or a cloud metadata service.
import { noLocalServer } from './home-fixture.mjs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchText, LocalDestinationError } from "../lib/web.mjs";

const open = { allowed: ["*"], denied: [] };
/** @param {Record<string, string[]>} table */
const resolver = (table) => async (/** @type {string} */ host) => table[host] ?? [];
/** @returns {{request: typeof fetch, urls: string[]}} */
function recorder(respond = () => new Response("ok")) {
  /** @type {string[]} */
  const urls = [];
  const request = /** @type {typeof fetch} */ (async (url) => { urls.push(String(url)); return respond(); });
  return { request, urls };
}

test("a wildcard allowance does not reach literal local or private addresses", async () => {
  for (const url of [
    "http://127.0.0.1:1234/v1/models", "http://localhost:1234/", "http://[::1]/",
    "http://10.0.0.5/", "http://192.168.1.1/", "http://2130706433/", "http://0x7f.1/", "http://[::ffff:127.0.0.1]/", "http://0.0.0.0/",
  ]) {
    const { request, urls } = recorder();
    await assert.rejects(() => fetchText(url, open, undefined, request, resolver({ localhost: ["127.0.0.1"] })), /local or private/, url);
    assert.deepEqual(urls, [], `${url}: no request may be sent`);
  }
});

test("a name that resolves to a private address is refused, even among public ones", async () => {
  const lookup = resolver({ "intranet.example": ["10.0.0.5"], "mixed.example": ["93.184.216.34", "127.0.0.1"] });
  for (const host of ["intranet.example", "mixed.example"]) {
    const { request, urls } = recorder();
    await assert.rejects(() => fetchText(`https://${host}/`, open, undefined, request, lookup), /local or private/);
    assert.deepEqual(urls, []);
  }
});

test("a redirect to a private address is refused before the second request", async () => {
  const { request, urls } = recorder(() => new Response(null, { status: 302, headers: { location: "http://192.168.1.1/admin" } }));
  const lookup = resolver({ "public.example": ["93.184.216.34"] });
  await assert.rejects(() => fetchText("https://public.example/", open, undefined, request, lookup), /local or private/);
  assert.deepEqual(urls, ["https://public.example/"]);
});

test("a host allowed by name may live on a private address", async () => {
  const lookup = resolver({ "localhost": ["127.0.0.1"], "docs.corp.example": ["10.0.0.5"], "wiki.corp.example": ["10.0.0.6"] });
  const policy = { allowed: ["docs.corp.example", "*.corp.example", "localhost", "*"], denied: [] };
  for (const url of ["https://docs.corp.example/", "https://wiki.corp.example/", "http://localhost:1234/"]) {
    const { request, urls } = recorder();
    assert.equal(await fetchText(url, policy, undefined, request, lookup), "ok");
    assert.deepEqual(urls, [url]);
  }
});

test("public hosts still work, and a name that does not resolve fails clearly", async () => {
  const { request, urls } = recorder();
  const lookup = resolver({ "public.example": ["93.184.216.34"] });
  assert.equal(await fetchText("https://public.example/", open, undefined, request, lookup), "ok");
  await assert.rejects(() => fetchText("https://nowhere.example/", open, undefined, request, lookup), /could not be resolved/);
  assert.equal(urls.length, 1);
});

test("a refused local destination names its host, so the caller can ask the user", async () => {
  const { request } = recorder();
  await assert.rejects(() => fetchText("http://localhost:1234/v1/models", open, undefined, request, resolver({})), (error) => {
    assert.ok(error instanceof LocalDestinationError);
    assert.equal(error.host, "localhost");
    return true;
  });
});

test("link-local and metadata addresses are refused even when allowed by name", async () => {
  const policy = { allowed: ["169.254.169.254", "meta.example", "*"], denied: [] };
  const lookup = resolver({ "meta.example": ["169.254.169.254"], "sneaky.example": ["169.254.169.254"] });
  for (const url of ["http://169.254.169.254/latest/meta-data/", "http://meta.example/", "http://sneaky.example/", "http://[fe80::1]/"]) {
    const { request, urls } = recorder();
    await assert.rejects(() => fetchText(url, policy, undefined, request, lookup), (error) => {
      assert.match(String(error), /cannot be allowed/);
      assert.ok(!(error instanceof LocalDestinationError), "no grant is offered");
      return true;
    }, url);
    assert.deepEqual(urls, []);
  }
});

test('socket lookup is pinned per hop, with the original Host and fresh checks on redirects', { skip: await noLocalServer() }, async t => {
  /** @type {string[]} */
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.headers.host + String(req.url));
    if (req.url === '/') res.writeHead(302, { location: '/next' });
    res.end('local test');
  });
  t.after(() => { server.close(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const bound = server.address();
  assert.ok(bound && typeof bound !== 'string');
  const host = 'fixture.invalid', authority = host + ':' + bound.port;
  const url = 'http://' + authority + '/';
  const policy = { allowed: [host], denied: [] };
  let lookups = 0;
  // This name cannot work through system DNS. Both sockets must use our answers.
  assert.equal(await fetchText(url, policy, undefined, undefined, async name => {
    assert.equal(name, host);
    lookups++;
    return ['127.0.0.1'];
  }), 'local test');
  assert.equal(lookups, 2);
  assert.deepEqual(requests, [authority + '/', authority + '/next']);
  lookups = 0;
  await assert.rejects(fetchText(url, policy, undefined, undefined,
    async () => [lookups++ ? '169.254.169.254' : '127.0.0.1']), /cannot be allowed/);
  assert.deepEqual(requests.slice(2), [authority + '/']);
});

test('named hosts still need valid answers and obey address denials, including mixed DNS replies', async () => {
  const { request, urls } = recorder();
  const url = 'https://trusted.example/', policy = { allowed: ['trusted.example'], denied: ['192.0.2.1'] };
  for (const answers of [[], ['bad'], ['fe80::1%lo0'], ['192.0.2.1'], ['::ffff:192.0.2.1'], ['10.0.0.5', '192.0.2.1']])
    await assert.rejects(fetchText(url, policy, undefined, request, async () => answers), /blocked|resolved/);
  await assert.rejects(fetchText(url, () => policy, undefined, request, async () => {
    policy.denied.push('trusted.example');
    return ['93.184.216.34'];
  }), /blocked/);
  assert.deepEqual(urls, []);
});

test('cancellation during DNS does not wait for or send to a late answer', async () => {
  const stop = new AbortController();
  const { request, urls } = recorder();
  const result = fetchText('https://waiting.invalid/', open, stop.signal, request, () => new Promise(() => {}));
  stop.abort();
  await assert.rejects(result, /aborted/);
  assert.deepEqual(urls, []);
});
