// web_fetch and web_search run in the host process, outside the OS sandbox.
// A wildcard allowance must therefore never reach the user's own machine,
// the local network or a cloud metadata service.
import { noLocalServer } from './home-fixture.mjs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchText, LocalDestinationError, webExcerpt } from "../lib/web.mjs";
import { WEB_TRUNCATED } from "../lib/tool-notices.mjs";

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

test("byte limits distinguish EOF from a partial response and preserve whole UTF-8 characters", async () => {
  const read = (/** @type {Uint8Array[]} */ chunks) => {
    const { request } = recorder(() => new Response(new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    })));
    return fetchText('https://public.example/', open, undefined, request, async () => ['93.184.216.34']);
  };
  for (const size of [511999, 512000, 512001]) {
    const bytes = Buffer.alloc(size, 'a');
    const page = await read([bytes.subarray(0, 512000), bytes.subarray(512000)]);
    assert.equal(page.truncated, size > 512000);
    assert.equal(page.text.length, Math.min(size, 512000));
  }
  const emoji = Buffer.from('😺');
  for (const n of [511996, 511997]) {
    const page = await read([Buffer.alloc(n, 'a'), emoji.subarray(0, 2), emoji.subarray(2)]);
    assert.equal(page.text.slice(n), n === 511996 ? '😺' : '');
    assert.equal(page.truncated, n > 511996);
  }
  const page = await read([Buffer.from('<p>Title</p><script>'), Buffer.alloc(512000, 'x')]);
  assert.deepEqual(webExcerpt(page), { text: 'Title\n' + WEB_TRUNCATED, truncated: true });
  const link = '<a class="result__a" href="https://example.com/">Title</a>';
  assert.deepEqual(webExcerpt(await read([Buffer.from(link), Buffer.alloc(512000, ' ')]), true),
    { text: 'Title\nhttps://example.com/\n' + WEB_TRUNCATED, truncated: true });
});

test('only HTML pages lose markup and indentation, including after redirects', async () => {
  const code = 'type Result<T> = T | Error;\n  if (a < b && c > 0) return 1;\n';
  const json = '{"type":"Map<K, V>", "spaces":"a  b"}';
  for (const [type, text, expected] of [
    ['Text/Plain; charset=UTF-8', code, code], ['text/markdown', code, code],
    ['application/javascript', code, code], ['application/json', json, json],
    ['application/problem+json', json, json], ['text/html', '<p>Title</p><script>hidden</script>', 'Title'],
    ['application/xhtml+xml', '<h1>Heading</h1>', 'Heading'], ['', '<p>Unlabelled</p>', 'Unlabelled'],
  ]) {
    let calls = 0;
    const page = await fetchText('https://public.example/', open, undefined, async () => ++calls === 1
      ? new Response(null, { status: 302, headers: { location: '/file', 'content-type': 'text/html' } })
      : new Response(Buffer.from(text), { headers: type ? { 'content-type': type } : {} }), async () => ['93.184.216.34']);
    assert.equal(calls, 2);
    assert.deepEqual(webExcerpt(page), { text: expected, truncated: false }, type);
  }
  const prefix = ' '.repeat(50000 - WEB_TRUNCATED.length - 2);
  assert.deepEqual(webExcerpt({ text: prefix + '😺' + code, truncated: false, mediaType: 'text/plain' }),
    { text: prefix + '\n' + WEB_TRUNCATED, truncated: true });
});

test('comparisons and malformed tags cannot swallow the next HTML element', () => {
  const text = 'a < b<p>next</p> 1 < 2 && 3 > 0<script>if (a < b) hidden()</script ><style>hidden</style>';
  assert.equal(webExcerpt({ text, truncated: false }).text, 'a < b next 1 < 2 && 3 > 0');
  const broken = '<script '.repeat(4000) + '<p>last</p>';
  assert.ok(webExcerpt({ text: broken, truncated: false }).text.endsWith('<script last'));
});

test("a web excerpt reserves room for exactly one notice and never splits a surrogate pair", () => {
  for (const size of [49999, 50000, 50001, 512000]) {
    const page = { text: 'a'.repeat(size), truncated: size === 512000 };
    const excerpt = webExcerpt(page);
    assert.equal(excerpt.text.length, Math.min(size, 50000));
    assert.equal(excerpt.truncated, size > 50000);
    assert.equal(excerpt.text.split(WEB_TRUNCATED).length, size > 50000 ? 2 : 1);
    if (!excerpt.truncated) assert.deepEqual(excerpt, page);
  }
  const prefix = 'x'.repeat(50000 - WEB_TRUNCATED.length - 2);
  const page = webExcerpt({ text: prefix + '😺' + 'y'.repeat(50), truncated: false });
  assert.deepEqual(page, { text: prefix + '\n' + WEB_TRUNCATED, truncated: true });
  assert.deepEqual(webExcerpt({ text: '<style>css</style>', truncated: true }), { text: WEB_TRUNCATED, truncated: true });
});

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
    assert.deepEqual(await fetchText(url, policy, undefined, request, lookup), { text: "ok", truncated: false, mediaType: 'text/plain' });
    assert.deepEqual(urls, [url]);
  }
});

test("public hosts still work, and a name that does not resolve fails clearly", async () => {
  const { request, urls } = recorder();
  const lookup = resolver({ "public.example": ["93.184.216.34"] });
  assert.deepEqual(await fetchText("https://public.example/", open, undefined, request, lookup), { text: "ok", truncated: false, mediaType: 'text/plain' });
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
    if (req.url === '/') res.writeHead(302, { location: '/next', 'content-type': 'text/html' });
    else res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('local <T> test');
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
  assert.deepEqual(await fetchText(url, policy, undefined, undefined, async name => {
    assert.equal(name, host);
    lookups++;
    return ['127.0.0.1'];
  }), { text: 'local <T> test', truncated: false, mediaType: 'text/plain' });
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
