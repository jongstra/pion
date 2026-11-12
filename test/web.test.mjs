// web_fetch and web_search run in the host process, outside the OS sandbox.
// A wildcard allowance must therefore never reach the user's own machine,
// the local network or a cloud metadata service.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchText, isPublicAddress } from "../lib/web.mjs";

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

test("isPublicAddress separates public addresses from local, private and reserved ones", () => {
  for (const ip of ["93.184.216.34", "8.8.8.8", "172.32.0.1", "2606:4700:4700::1111"]) {
    assert.equal(isPublicAddress(ip), true, ip);
  }
  for (const ip of [
    "127.0.0.1", "127.8.9.1", "0.0.0.0", "10.1.2.3", "172.16.0.1", "172.31.255.254", "192.168.1.10",
    "169.254.169.254", "100.64.0.1", "198.18.0.1", "224.0.0.1", "255.255.255.255",
    "::1", "::", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "64:ff9b::7f00:1", "not-an-address",
  ]) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
});

test("a wildcard allowance does not reach literal local or private addresses", async () => {
  for (const url of [
    "http://127.0.0.1:1234/v1/models", "http://localhost:1234/", "http://[::1]/", "http://169.254.169.254/latest/meta-data/",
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
  const { request, urls } = recorder(() => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/" } }));
  const lookup = resolver({ "public.example": ["93.184.216.34"] });
  await assert.rejects(() => fetchText("https://public.example/", open, undefined, request, lookup), /local or private/);
  assert.deepEqual(urls, ["https://public.example/"]);
});

test("a host allowed by name may live on a private address", async () => {
  const lookup = resolver({ "docs.corp.example": ["10.0.0.5"], "wiki.corp.example": ["10.0.0.6"] });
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
