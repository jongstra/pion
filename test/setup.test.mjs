// `pion setup`: what it suggests, whom it gives an API key, what it saves and
// when it saves nothing. The questions are answered by a script and the model
// servers are stand-ins on loopback; the terminal side (bin/setup.mjs) is only
// checked for staying quiet where nobody can answer. Whether a suggested model
// really calls tools on a real server is not seen here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { loadEndpoints } from "../lib/endpoints.mjs";
import { storedApiKey } from "../lib/provider-models.mjs";
import { MODELS, SERVERS, SetupStopped, checkToolCall, isModel, preferredServer, setup, suggestions, typedAddress } from "../lib/setup.mjs";
import { noLocalServer, tempFolder } from "./home-fixture.mjs";

const root = resolve(import.meta.dirname, "..");
const templates = join(root, "templates/agent");
const skip = await noLocalServer();
const MAC = { mac: true, omlx: true, memory: 64, container: false }, LINUX = { mac: false, omlx: false, memory: 16, container: false };
const FILES = ["models.json", "auth.json", "settings.json"];

/** A config folder as a first install leaves it. */
function agentFolder() {
  const dir = tempFolder("pion-setup-");
  cpSync(templates, dir, { recursive: true });
  return dir;
}
/** @param {string} dir @param {string} name */
const json = (dir, name) => JSON.parse(readFileSync(join(dir, name), "utf8"));
/** @param {string} dir */
const contents = dir => FILES.map(name => readFileSync(join(dir, name), "utf8"));

/** Answers in order. A question too many ends the input, as Ctrl+D does. @param {string[]} answers */
function script(answers) {
  /** @type {string[]} */ const said = [];
  const next = async (/** @type {string} */ question) => { said.push(question); return answers.shift() ?? null; };
  return { io: { say: (/** @type {string[]} */ ...lines) => { said.push(...lines); }, ask: next, secret: next }, text: () => said.join("\n"), left: answers };
}

/** @typedef {{ url: string, key?: string, body?: any }} Seen */
/** A stand-in for a model server.
 * @param {import("node:test").TestContext} t
 * @param {{ probe?: Record<string, unknown>, key?: string, models?: object[], reply?: object[] }} options `probe`: answers by path */
async function modelServer(t, { probe = {}, key, models = [], reply = CALL }) {
  /** @type {Seen[]} */ const seen = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", data => { body += data; });
    req.on("end", () => {
      const url = req.url ?? "";
      seen.push({ url, key: req.headers.authorization, ...(body && { body: JSON.parse(body) }) });
      res.setHeader("content-type", "application/json");
      if (url in probe) return res.end(JSON.stringify(probe[url]));
      if (key && req.headers.authorization !== `Bearer ${key}`) { res.statusCode = 401; return res.end("{}"); }
      if (url === "/v1/models") return res.end(JSON.stringify({ data: models }));
      if (url !== "/v1/chat/completions") { res.statusCode = 404; return res.end("{}"); }
      res.setHeader("content-type", "text/event-stream");
      res.end([...reply.map(choice => `data: ${JSON.stringify({ id: "r", choices: [{ index: 0, ...choice }] })}`), "data: [DONE]", ""].join("\n\n"));
    });
  });
  await new Promise(done => server.listen(0, "127.0.0.1", () => done(undefined)));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
  return { baseUrl: `http://127.0.0.1:${port}/v1`, seen };
}
const call = (/** @type {string} */ name, args = '{"path":"notes.txt"}') => [
  { delta: { role: "assistant", tool_calls: [{ index: 0, id: "c1", type: "function", function: { name, arguments: args } }] } },
  { delta: {}, finish_reason: "tool_calls" }];
const CALL = call("read_file");
const TALK = [{ delta: { role: "assistant", content: "Sure, I will read it." } }, { delta: {}, finish_reason: "stop" }];
const OMLX = { "/health": { status: "healthy", engine_pool: { model_count: 1 } } };

/** Setup's own list, with one server at another address and the others off.
 * @param {string} id @param {string} baseUrl */
const only = (id, baseUrl) => SERVERS.map(server => ({ ...server, baseUrl: server.id === id ? baseUrl : "http://127.0.0.1:1/v1" }));

const uncensored = (/** @type {{ repo: string }} */ { repo }) => /uncensored|abliterat|heretic/i.test(repo);
test("suggestions fit the machine, and an uncensored one says so and has a regular one beside it", () => {
  assert.equal(preferredServer(MAC), "omlx");
  assert.equal(preferredServer({ ...MAC, omlx: false }), "unsloth", "an Intel Mac or an old macOS cannot run oMLX");
  assert.equal(preferredServer(LINUX), "unsloth");
  for (const { id } of SERVERS) for (const memory of [8, 16, 32, 64, 256]) {
    const offered = suggestions(id, { ...MAC, memory });
    assert.ok(offered.length, `${id} with ${memory} GB`);
    // Memory for the model, the system and a chat.
    for (const model of offered) assert.ok(parseFloat(model.size) < memory * 0.6, `${model.repo} on ${memory} GB`);
    assert.ok(offered.some(model => !uncensored(model)), `a regular model for ${id} with ${memory} GB`);
  }
  for (const model of MODELS.filter(uncensored)) assert.match(model.note ?? "", /^uncensored: /);
  const names = (/** @type {number} */ memory) => suggestions("omlx", { ...MAC, memory }).map(({ repo }) => repo.split("/")[0]);
  assert.deepEqual([names(8), names(32), names(256)], [["mlx-community"], ["jongstra", "Shiftedx"], ["jongstra", "Shiftedx"]]);
  for (const memory of [16, 24]) assert.deepEqual(suggestions("omlx", { ...MAC, memory }).map(({ repo }) => repo), ["jongstra/Spark-X2.6-4B-Sharp-oQ8-fp16"]);
  const spark = suggestions("unsloth", LINUX)[0];
  for (const id of ["sharp-spark-x2.6-4b", "peculiar-ragdoll/Sharp-Spark-X2.6-4B-GGUF", "Sharp-Spark-X2.6-4B-Q6_K_XL"]) assert.ok(isModel(spark, id), id);
  assert.ok(!isModel(spark, "spark-x2.6-4b"));
});

test("a typed address is completed, and one with a password or a query is refused", () => {
  assert.equal(typedAddress("192.168.1.20:8000"), "http://192.168.1.20:8000/v1");
  assert.equal(typedAddress("https://models.example/api/v1/"), "https://models.example/api/v1");
  for (const text of ["", "http://me:pw@host/v1", "http://host/v1?key=1", "ftp://host", "not an address"]) assert.equal(typedAddress(text), null, text);
});

test("a first setup asks for the key, tries a tool call and replaces the template's server", { skip }, async t => {
  const key = "!se$HOME$$cret";
  const { baseUrl, seen } = await modelServer(t, { probe: OMLX, key, models: [
    { id: "Muse-Glimmer-1.5-30B-DFlash2-MLX-4bit" }, { id: "Other-7B" }, { id: "Muse-Glimmer-1.5-30B-QAD-INT4-Vision-MLX" },
    { id: "Muse-Glimmer-1.5-30B-Uncensored-QAD-Q4-Q6-MLX" }, { id: "Muse-Glimmer-1.5-30B-Uncensored-QAD-Q4-MLX", max_model_len: 1048576 }] });
  const dir = agentFolder(), run = script(["", "wrong", key, ""]);
  await setup({ agentDir: dir, templates, io: run.io, machine: MAC, servers: only("omlx", baseUrl) });
  assert.deepEqual(json(dir, "settings.json"), { ...json(templates, "settings.json"),
    defaultProvider: "omlx", defaultModel: "Muse-Glimmer-1.5-30B-Uncensored-QAD-Q4-MLX", enabledModels: ["omlx/**"] });
  assert.deepEqual(loadEndpoints(dir), [{ id: "omlx", baseUrl }]);
  assert.match(readFileSync(join(dir, "models.json"), "utf8"), /^\/\/ Pion LLM endpoints/, "comments stay");
  // Saved so that pi reads back what was typed, not a variable or a command.
  assert.equal(storedApiKey(dir, "omlx"), key);
  assert.equal(statSync(join(dir, "auth.json")).mode & 0o077, 0);
  assert.ok(!run.text().includes(key), "the key is not shown");
  assert.match(run.text(), /The server refused that key/);
  assert.match(run.text(), /1\. Muse-Glimmer-1\.5-30B-Uncensored-QAD-Q4-MLX \(suggested, uncensored: it refuses less[^\n]*\n +2\. Muse-Glimmer-1\.5-30B-QAD-INT4-Vision-MLX \(the regular version\)\n +3\. Other-7B\n +4\. Muse-Glimmer-1\.5-30B-Uncensored-QAD-Q4-Q6-MLX\n +5\. Muse-Glimmer-1\.5-30B-DFlash2/,
    "the suggestions first, a draft model last");
  assert.match(run.text(), /context window of 1,048,576 tokens/);
  const request = seen.find(({ body }) => body);
  assert.equal(request?.key, `Bearer ${key}`);
  assert.equal(request?.body.tools[0].function.name, "read_file");
  assert.equal(seen.find(({ url }) => url === "/health")?.key, undefined, "no key goes to a server that is not recognized yet");
});

test("a later setup keeps the user's other servers, comments, keys and model list", { skip }, async t => {
  const { baseUrl } = await modelServer(t, { probe: OMLX, models: [{ id: "org/New-Model" }, { id: "Old" }] });
  const dir = agentFolder();
  const models = `{
  // Mine.
  "providers": {
    "work": { "baseUrl": "https://models.example/v1", "maxTokens": 9000 }
  }
}
`;
  writeFileSync(join(dir, "models.json"), models);
  writeFileSync(join(dir, "auth.json"), JSON.stringify({ work: { type: "api_key", key: "$WORK_KEY" } }));
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ theme: "dark", defaultProvider: "work", defaultModel: "m", enabledModels: ["work/m"] }));
  const answers = () => script(["1", "1"]);
  await setup({ agentDir: dir, templates, io: answers().io, machine: LINUX, servers: only("omlx", baseUrl) });
  assert.equal(readFileSync(join(dir, "models.json"), "utf8"),
    models.replace('"providers": {', `"providers": {\n    "omlx": { "baseUrl": "${baseUrl}" },`));
  assert.deepEqual(json(dir, "auth.json"), { work: { type: "api_key", key: "$WORK_KEY" }, omlx: { type: "api_key", key: "unused" } });
  assert.deepEqual(json(dir, "settings.json"), { theme: "dark", defaultProvider: "omlx", defaultModel: "org/New-Model", enabledModels: ["work/m", "omlx/**"] });
  // The same choice again changes nothing. A list that covers it stays narrow.
  const before = contents(dir);
  await setup({ agentDir: dir, templates, io: answers().io, machine: LINUX, servers: only("omlx", baseUrl) });
  assert.deepEqual(contents(dir), before);
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ enabledModels: ["omlx/org/New-Model"] }));
  await setup({ agentDir: dir, templates, io: answers().io, machine: LINUX, servers: only("omlx", baseUrl) });
  assert.deepEqual(json(dir, "settings.json").enabledModels, ["omlx/org/New-Model"]);
});

test("another program on the port gets no key, and stopping at any question saves nothing", { skip }, async t => {
  const other = await modelServer(t, { probe: { "/health": { status: "ok" } }, key: "k" });
  const real = await modelServer(t, { probe: OMLX, key: "k", models: [{ id: "m" }] });
  const dir = agentFolder(), before = contents(dir);
  writeFileSync(join(dir, "auth.json"), JSON.stringify({ omlx: { type: "api_key", key: "saved" } }));
  before[1] = readFileSync(join(dir, "auth.json"), "utf8");
  const stops = async (/** @type {string} */ baseUrl, /** @type {string[]} */ answers) => {
    const run = script(answers);
    await assert.rejects(setup({ agentDir: dir, templates, io: run.io, machine: MAC, servers: only("omlx", baseUrl) }), SetupStopped);
    assert.deepEqual(contents(dir), before);
    return run.text();
  };
  assert.match(await stops(other.baseUrl, ["1", "", "q"]), /Something else answers on http:\/\/127\.0\.0\.1:\d+, not oMLX/);
  assert.deepEqual(other.seen.map(({ url, key }) => [url, key]), [["/health", undefined], ["/health", undefined]]);
  for (const answers of [[], ["q"], ["1"], ["1", "k"], ["1", "k", "q"], ["1", "a", "b", "c"]]) await stops(real.baseUrl, answers);
  // Not running yet: the steps name the suggestion, and Unsloth's own tools are off in the command.
  assert.match(await stops("http://127.0.0.1:1/v1", ["1", "", "q"]), /oMLX is not running[^]*jongstra\/Muse-Glimmer[^\n]*uncensored: [^]*Or: Shiftedx\/[^\n]*regular[^]*Still no answer/);
  assert.match(await stops("http://127.0.0.1:1/v1", ["2", "q"]), /unsloth run --model peculiar-ragdoll\/Sharp-Spark-X2\.6-4B-GGUF:Q6_K_XL --disable-tools/);
  writeFileSync(join(dir, "settings.json"), "{ broken");
  before[2] = "{ broken";
  assert.equal(await stops(real.baseUrl, ["1", "k", "1"]), "", "a broken file is reported before the first question");
});

test("a model that does not call the tool is not saved unless the user insists", { skip }, async t => {
  const { baseUrl } = await modelServer(t, { probe: OMLX, models: [{ id: "talker" }], reply: TALK });
  const dir = agentFolder(), before = contents(dir), servers = only("omlx", baseUrl);
  const run = script(["", "", "1", "q"]);
  await assert.rejects(setup({ agentDir: dir, templates, io: run.io, machine: MAC, servers }), SetupStopped);
  assert.match(run.text(), /answered without calling the tool/);
  assert.deepEqual(contents(dir), before);
  await setup({ agentDir: dir, templates, io: script(["", "", "2"]).io, machine: MAC, servers });
  assert.equal(json(dir, "settings.json").defaultModel, "talker");
  const outcome = async (/** @type {object[]} */ reply) => {
    const server = await modelServer(t, { reply });
    return checkToolCall({ id: "s", baseUrl: server.baseUrl }, { id: "m" }, "k");
  };
  assert.equal(await outcome(CALL), null);
  assert.match(await outcome(call("read_file.read_file")) ?? "", /cannot use \(read_file\.read_file\)/);
  assert.match(await outcome(call("read_file", "{}")) ?? "", /cannot use/);
  assert.match(await checkToolCall({ id: "s", baseUrl: "http://127.0.0.1:1/v1" }, { id: "m" }, "k") ?? "", /The request failed/);
});

test("another address gets a name of its own, or the one it already has", { skip }, async t => {
  const { baseUrl } = await modelServer(t, { models: [{ id: "m" }] });
  const dir = agentFolder(), servers = only("omlx", "http://127.0.0.1:1/v1");
  writeFileSync(join(dir, "models.json"), '{ "providers": { "work": { "baseUrl": "https://models.example/v1" } } }');
  const run = script(["4", "nonsense address", baseUrl, "WORK", "a/b", "office", "1"]);
  await setup({ agentDir: dir, templates, io: run.io, machine: MAC, servers });
  assert.deepEqual(run.left, []);
  assert.deepEqual(loadEndpoints(dir).map(({ id }) => id), ["office", "work"]);
  assert.equal(json(dir, "settings.json").defaultProvider, "office");
  await setup({ agentDir: dir, templates, io: script(["4", baseUrl.replace("127.0.0.1", "localhost"), "1"]).io, machine: MAC, servers });
  assert.deepEqual(loadEndpoints(dir).map(({ id }) => id), ["office", "work"]);
});

test("without a terminal the installer's offer is silent, and pion setup says what to do", () => {
  const run = (/** @type {string[]} */ ...args) => spawnSync(process.execPath, [join(root, "bin/setup.mjs"), ...args], { encoding: "utf8", input: "", timeout: 30000 });
  const offer = run("--offer");
  assert.deepEqual([offer.status, offer.stdout, offer.stderr], [0, "", ""]);
  const direct = run();
  assert.equal(direct.status, 1);
  assert.match(direct.stderr, /run it in a terminal/);
  assert.match(run("extra").stderr, /Usage: pion setup/);
});
