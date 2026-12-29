// `pion setup`: what it suggests, whom it gives an API key, what it saves and
// when it saves nothing. The questions are answered by a script and the model
// servers are stand-ins on loopback; the terminal side (bin/setup.mjs) is only
// checked for staying quiet where nobody can answer. Whether a suggested model
// really calls tools on a real server is not seen here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { seedConfig } from "../lib/config-home.mjs";
import { loadEndpoints } from "../lib/endpoints.mjs";
import { storedApiKey } from "../lib/pi-credentials.mjs";
import { discoverModels } from "../lib/provider-models.mjs";
import { checkToolCall } from "../lib/model-check.mjs";
import { MODELS, SERVERS, emulatesBf16, isModel, preferredServer, suggestions } from "../lib/model-servers.mjs";
import { SetupStopped, setup, typedAddress } from "../lib/setup.mjs";
import { SESSION_DIR_ENV } from "../lib/session-folder.mjs";
import { noLocalServer, tempFolder } from "./home-fixture.mjs";

const root = resolve(import.meta.dirname, "..");
const templates = join(root, "templates/agent");
const skip = await noLocalServer();
const MAC = { mac: true, omlx: true, emulatesBf16: false, memory: 64, container: false };
const LINUX = { mac: false, omlx: false, emulatesBf16: false, memory: 16, container: false };
const FILES = ["models.json", "auth.json", "settings.json"];
delete process.env[SESSION_DIR_ENV]; // Ignore the host's session storage preference.

/** A config folder as a first install leaves it. The servers are never the
 * real addresses: something may run there on the machine that tests. */
function agentFolder(machine = LINUX, servers = only("", "")) {
  const dir = tempFolder("pion-setup-");
  seedConfig(dir, templates, { machine, servers });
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
  const say = (/** @type {string[]} */ ...lines) => { said.push(...lines); };
  return { io: { say, progress: say, ask: next, secret: next }, text: () => said.join("\n"), left: answers };
}

/** @typedef {{ url: string, key?: string, body?: any }} Seen */
/** A stand-in for a model server.
 * @param {import("node:test").TestContext} t
 * @param {{ probe?: Record<string, unknown>, key?: string, openList?: boolean, models?: object[], reply?: object[], downloads?: object[] }} options
 *   `probe`: answers by path. `openList`: the models are listed without the key.
 *   `downloads`: how oMLX's download goes, a step per question. Its last step stays */
async function modelServer(t, { probe = {}, key, openList = false, models = [], reply = CALL, downloads }) {
  /** @type {string | undefined} */ let repo;
  /** @type {Seen[]} */ const seen = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", data => { body += data; });
    req.on("end", () => {
      const url = req.url ?? "";
      seen.push({ url, key: req.headers.authorization, ...(body && { body: JSON.parse(body) }) });
      res.setHeader("content-type", "application/json");
      if (url in probe) return res.end(JSON.stringify(probe[url]));
      if (key && !(openList && url === "/v1/models") && req.headers.authorization !== `Bearer ${key}`) {
        res.statusCode = 401;
        return res.end(JSON.stringify({ error: { message: `Rejected credential ${req.headers.authorization}` } }));
      }
      if (url === "/v1/models") return res.end(JSON.stringify({ data: models }));
      if (downloads && url === "/admin/api/hf/download") { repo = JSON.parse(body).repo_id; return res.end('{"success":true}'); }
      if (downloads && url === "/admin/api/hf/tasks") {
        const step = repo && /** @type {any} */ (downloads.length > 1 ? downloads.shift() : downloads[0]);
        if (step?.status === "completed") models.push({ id: repo?.split("/").pop() });
        return res.end(JSON.stringify({ tasks: step ? [{ repo_id: repo, ...step }] : [] }));
      }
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

// Sees the link and the size. Which machine gets a model is not read from there.
test("the reference guide names every model setup suggests, with its size", () => {
  const guide = readFileSync(join(root, "docs/reference.md"), "utf8").replace(/\s+/g, " ");
  for (const { repo, size } of MODELS) assert.ok(guide.includes(`(https://huggingface.co/${repo}) (${size})`), `${repo} (${size})`);
});

test("a typed address is completed, and one with a password or a query is refused", () => {
  assert.equal(typedAddress("192.168.1.20:8000"), "http://192.168.1.20:8000/v1");
  assert.equal(typedAddress("https://models.example/api/v1/"), "https://models.example/api/v1");
  for (const text of ["", "http://me:pw@host/v1", "http://host/v1?key=1", "http://host/v1?", "http://host/v1#", "ftp://host", "not an address"]) {
    assert.equal(typedAddress(text), null, text);
  }
});

test("a new install points to oMLX where it runs and to Unsloth Studio elsewhere, on the small Sharp Spark", () => {
  const seeded = (/** @type {typeof MAC} */ machine, folder = templates) => {
    const dir = tempFolder("pion-setup-"), result = seedConfig(dir, folder, { machine });
    const { defaultProvider, defaultModel, enabledModels } = json(dir, "settings.json"), { _help, ...keys } = json(dir, "auth.json");
    return { dir, result, start: [loadEndpoints(dir), defaultProvider, defaultModel, enabledModels, keys] };
  };
  const expected = (/** @type {string} */ id) => {
    const { baseUrl, model } = SERVERS.find(server => server.id === id) ?? assert.fail(id);
    return [[{ id, baseUrl }], id, model, [`${id}/**`], { [id]: { type: "api_key", key: "unused" } }];
  };
  const mac = seeded(MAC);
  assert.deepEqual(mac.start, expected("omlx"));
  assert.deepEqual(seeded(LINUX).start, expected("unsloth"));
  assert.deepEqual(seeded({ ...MAC, omlx: false }).start, expected("unsloth"), "an Intel Mac or an old macOS");
  // The template by itself is right for a machine Pion knows nothing about.
  assert.deepEqual([loadEndpoints(templates), json(templates, "settings.json").defaultModel], [expected("unsloth")[0], expected("unsloth")[2]]);
  assert.ok(MODELS.filter(uncensored).every(model => SERVERS.every(server => !isModel(model, server.model))), "nobody starts with an uncensored model without being told");
  assert.match(readFileSync(join(mac.dir, "models.json"), "utf8"), /^\/\/ Pion LLM endpoints/, "comments stay");
  assert.equal(statSync(join(mac.dir, "auth.json")).mode & 0o077, 0);
  // Once there is a file, it is the user's. An organization's templates are copied as they are.
  const before = contents(mac.dir);
  assert.equal(seedConfig(mac.dir, templates, { machine: LINUX }).fresh, false);
  assert.deepEqual(contents(mac.dir), before);
  const own = tempFolder("pion-templates-");
  cpSync(templates, own, { recursive: true });
  writeFileSync(join(own, "models.json"), '{ "providers": { "org": { "baseUrl": "https://models.example/v1" } } }');
  const organization = seeded(MAC, own);
  assert.equal(organization.result.fresh, false);
  assert.deepEqual(contents(organization.dir), contents(own));
});

test("a first setup asks for the key, tries a tool call and replaces the template's model", { skip }, async t => {
  const key = "!se$HOME$$cret";
  const { baseUrl, seen } = await modelServer(t, { probe: OMLX, key, models: [
    { id: "Muse-Glimmer-1.5-30B-DFlash2-MLX-4bit" }, { id: "Other-7B" }, { id: "Muse-Glimmer-1.5-30B-QAD-INT4-Vision-MLX" },
    { id: "Muse-Glimmer-1.5-30B-Uncensored-QAD-Q4-Q6-MLX" }, { id: "Muse-Glimmer-1.5-30B-Uncensored-QAD-Q4-MLX", model_type: "vlm", max_model_len: 1048576 }] });
  const servers = only("omlx", baseUrl), dir = agentFolder(MAC, servers), run = script(["", "wrong", key, ""]);
  await setup({ agentDir: dir, templates, io: run.io, machine: MAC, servers });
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
  assert.match(run.text(), /Images you attach.*"vision": "off"/);
  assert.equal(seen.filter(({ body }) => body).length, 1, "vision adds no test request");
  const request = seen.find(({ body }) => body);
  assert.equal(request?.key, `Bearer ${key}`);
  assert.equal(request?.body.tools[0].function.name, "read_file");
  assert.equal(seen.find(({ url }) => url === "/health")?.key, undefined, "no key goes to a server that is not recognized yet");
  assert.ok(seen.every(({ url }) => url !== "/api/v0/models"), "oMLX never receives LM Studio requests");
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

test("reselecting a covered model keeps the list, including bare IDs, suffixes and literal globs", { skip }, async t => {
  const models = ["m", "instruct[1m]", "instruct1", "org/selected", "other"].map(id => ({ id }));
  const { baseUrl } = await modelServer(t, { models });
  const dir = agentFolder();
  writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { office: { baseUrl } } }));
  for (const [id, rule] of [
    ["m", "m"], ["m", "office/m"], ["m", "office/m:high"], ["m", " OFFICE/m* "],
    ["instruct[1m]", "office/instruct[1m]"], ["org/selected", "org/selected"],
  ]) {
    const settings = { defaultProvider: "office", defaultModel: id, enabledModels: [rule] };
    writeFileSync(join(dir, "settings.json"), JSON.stringify(settings));
    await setup({ agentDir: dir, templates, io: script(["1", baseUrl, "1"]).io, machine: LINUX, servers: [] });
    assert.deepEqual(json(dir, "settings.json"), settings, rule);
  }
});

test("setup asks before widening a list when a literal ID looks like a matching pattern", { skip }, async t => {
  const { baseUrl } = await modelServer(t, { models: [{ id: "instruct1" }, { id: "instruct[1m]" }] });
  const dir = agentFolder(), literal = "office/instruct[1m]";
  writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { office: { baseUrl } } }));
  const run = (/** @type {string} */ answer) => setup({ agentDir: dir, templates, machine: LINUX, servers: [],
    io: script(["1", baseUrl, "1", answer]).io });
  for (const [answer, extra] of [["q", ""], ["", "office/instruct1"], ["2", "office/**"]]) {
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ enabledModels: [literal] }));
    if (answer === "q") {
      const before = contents(dir);
      await assert.rejects(run(answer), SetupStopped);
      assert.deepEqual(contents(dir), before);
    } else {
      await run(answer);
      assert.deepEqual(json(dir, "settings.json").enabledModels, [literal, extra]);
    }
  }
});

test("choosing one new literal ID keeps a lookalike outside the list", { skip }, async t => {
  const { baseUrl } = await modelServer(t, { models: [{ id: "instruct[1m]" }, { id: "instruct1" }] });
  const dir = agentFolder();
  writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { office: { baseUrl } } }));
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ enabledModels: ["office/other"] }));
  const run = (/** @type {string[]} */ answers) => setup({ agentDir: dir, templates, machine: LINUX, servers: [],
    io: script(["1", baseUrl, ...answers]).io });
  await run(["1", "1"]);
  const saved = contents(dir);
  await run(["1"]);
  await assert.rejects(run(["2", "q"]), SetupStopped);
  assert.deepEqual(contents(dir), saved);
});

test("a model list changed while setup is open wins over the original settings", { skip }, async t => {
  const { baseUrl } = await modelServer(t, { models: [{ id: "m" }] });
  const dir = agentFolder();
  const settings = { enabledModels: ["office/m"] };
  const { io } = script(["1", baseUrl, "office", "1"]);
  const original = io.ask;
  io.ask = async prompt => {
    writeFileSync(join(dir, "settings.json"), JSON.stringify(settings));
    return original(prompt);
  };
  const before = contents(dir).slice(0, 2);
  await assert.rejects(setup({ agentDir: dir, templates, io, machine: LINUX, servers: [] }), /approved models changed/);
  assert.deepEqual(contents(dir).slice(0, 2), before);
  assert.deepEqual(json(dir, "settings.json"), settings);
});

test("the first server stays for someone who uses it", { skip }, async t => {
  const { baseUrl } = await modelServer(t, { probe: OMLX, models: [{ id: "m" }] });
  /** @type {Record<string, (dir: string) => void>} */
  const uses = {
    "a saved chat": dir => { mkdirSync(join(dir, "sessions/--work--"), { recursive: true }); writeFileSync(join(dir, "sessions/--work--/1.jsonl"), "{}\n"); },
    "project state from an external --session": dir => mkdirSync(join(dir, "projects/work"), { recursive: true }),
    "a custom session directory": dir => writeFileSync(join(dir, "settings.json"), JSON.stringify({ ...json(dir, "settings.json"), sessionDir: "sessions-2" })),
    "edited image settings": dir => writeFileSync(join(dir, "settings.json"), JSON.stringify({ ...json(dir, "settings.json"), images: { blockImages: true } })),
    "another default model": dir => writeFileSync(join(dir, "settings.json"), JSON.stringify({ ...json(dir, "settings.json"), defaultModel: "mine" })),
    "a key": dir => writeFileSync(join(dir, "auth.json"), JSON.stringify({ unsloth: { type: "api_key", key: "mine" } })),
  };
  const after = async (/** @type {(dir: string) => void} */ prepare) => {
    const dir = agentFolder();
    prepare(dir);
    await setup({ agentDir: dir, templates, io: script(["1", "1"]).io, machine: LINUX, servers: only("omlx", baseUrl) });
    return [loadEndpoints(dir).map(({ id }) => id).sort(), json(dir, "settings.json").enabledModels];
  };
  for (const [name, use] of Object.entries(uses)) assert.deepEqual(await after(use), [["omlx", "unsloth"], ["unsloth/**", "omlx/**"]], name);
  assert.deepEqual(await after(dir => mkdirSync(join(dir, "sessions/--work--"), { recursive: true })), [["omlx"], ["omlx/**"]], "an empty folder is no chat");
  const custom = tempFolder('pion-external-sessions-');
  writeFileSync(join(custom, "1.jsonl"), "{}\n");
  process.env[SESSION_DIR_ENV] = custom;
  t.after(() => { delete process.env[SESSION_DIR_ENV]; });
  assert.deepEqual(await after(() => {}), [["omlx", "unsloth"], ["unsloth/**", "omlx/**"]], "session directory from environment");
});

test("a missing, malformed or late key can still be entered", { skip }, async t => {
  // This server lists its models to everyone and wants the key for the chat.
  const { baseUrl, seen } = await modelServer(t, { probe: OMLX, key: "right", openList: true, models: [{ id: "m" }] });
  const dir = agentFolder(), servers = only("omlx", baseUrl);
  const late = script(["1", "1", "1", "sk-abc…def", "wrong", "1", "right"]);
  await setup({ agentDir: dir, templates, io: late.io, machine: MAC, servers });
  assert.equal(storedApiKey(dir, "omlx"), "right");
  assert.match(late.text(), /rejected the key \(HTTP 401\)[^]*What now\?\n +1\. Enter an API key\n +2\. Choose again/);
  assert.doesNotMatch(late.text(), /Rejected credential|Bearer|wrong|right/);
  assert.match(late.text(), /has a character that an API key cannot have/);
  assert.doesNotMatch(late.text(), /needs a model that calls tools/, "the model is not to blame");
  assert.deepEqual(seen.filter(({ body }) => body).map(({ key }) => key), ["Bearer unused", "Bearer wrong", "Bearer right"]);
  // A saved key that cannot be sent is named, not reported as a server that is down.
  writeFileSync(join(dir, "auth.json"), JSON.stringify({ omlx: { type: "api_key", key: "sk-…" } }));
  const saved = script(["1", "right", "1"]);
  await setup({ agentDir: dir, templates, io: saved.io, machine: MAC, servers });
  assert.match(saved.text(), /The saved key has a character/);
  assert.equal(storedApiKey(dir, "omlx"), "right");
  // Without a key yet, setup says where to find it.
  const locked = await modelServer(t, { probe: OMLX, key: "right", models: [{ id: "m" }] });
  const first = script(["1"]);
  await assert.rejects(setup({ agentDir: agentFolder(), templates, io: first.io, machine: MAC, servers: only("omlx", locked.baseUrl) }), SetupStopped);
  assert.match(first.text(), /The server asks for an API key\. You created it when you set up oMLX/);
});

test('clearing a rejected key tests and saves the placeholder used on restart', { skip }, async t => {
  const { baseUrl, seen } = await modelServer(t, { models: [{ id: 'm' }] });
  const previous = process.env.FIXTURE_API_KEY;
  t.after(() => {
    if (previous === undefined) delete process.env.FIXTURE_API_KEY;
    else process.env.FIXTURE_API_KEY = previous;
  });
  for (const fromEnv of [false, true]) {
    const dir = agentFolder();
    const invalid = 'bad-…';
    process.env.FIXTURE_API_KEY = fromEnv ? invalid : 'other';
    writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: { fixture: { baseUrl, lmStudioMetadata: false } } }));
    writeFileSync(join(dir, 'auth.json'), JSON.stringify(fromEnv ? {} : { fixture: { type: 'api_key', key: invalid } }));
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ enabledModels: ['fixture/**'] }));
    const answers = ['', baseUrl, ''];
    const before = contents(dir);
    const run = (/** @type {string[]} */ input) => setup({ agentDir: dir, templates, servers: [], machine: LINUX, io: script(input).io });
    await assert.rejects(run([...answers, 'q']), SetupStopped);
    assert.deepEqual(contents(dir), before);
    seen.length = 0;
    await run([...answers, '']);
    const key = storedApiKey(dir, 'fixture');
    assert.equal(key, 'unused');
    assert.equal((await discoverModels(loadEndpoints(dir)[0], key)).status, 'available');
    assert.deepEqual(seen.map(r => r.key), ['Bearer unused', 'Bearer unused', 'Bearer unused']);
  }
});

test("quitting at a hidden key prompt never sends the answer or saves settings", { skip }, async t => {
  for (const openList of [false, true]) {
    const { baseUrl, seen } = await modelServer(t, { probe: OMLX, key: "right", openList, models: [{ id: "m" }] });
    const dir = agentFolder(), before = contents(dir);
    const run = script(openList ? ["1", "1", "1", " Quit "] : ["1", "q"]);
    await assert.rejects(setup({ agentDir: dir, templates, io: run.io, machine: MAC, servers: only("omlx", baseUrl) }), SetupStopped);
    assert.match(run.text(), /API key for omlx/);
    assert.ok(seen.every(({ key }) => !key || key === "Bearer unused"));
    assert.deepEqual(contents(dir), before);
  }
});

test("oMLX is offered only where it can run or already does", { skip }, async t => {
  const { baseUrl } = await modelServer(t, { probe: OMLX });
  const offered = async (/** @type {typeof MAC} */ machine, /** @type {string} */ url) => {
    const run = script([]);
    await assert.rejects(setup({ agentDir: agentFolder(), templates, io: run.io, machine, servers: only("omlx", url) }), SetupStopped);
    return /\d\. oMLX/.test(run.text());
  };
  const off = "http://127.0.0.1:1/v1";
  assert.deepEqual([await offered(MAC, off), await offered(LINUX, off), await offered(LINUX, baseUrl)], [true, false, true]);
});

test("oMLX downloads a suggested model when the user picks it, and setup goes on with it", { skip }, async t => {
  const repo = "jongstra/Spark-X2.6-4B-Sharp-oQ8-fp16", id = "Spark-X2.6-4B-Sharp-oQ8-fp16";
  const small = { ...MAC, memory: 16 }, asked = (/** @type {Seen[]} */ seen) => seen.filter(({ url }) => url === "/admin/api/hf/download");
  const run = async (/** @type {Parameters<typeof modelServer>[1]} */ options, /** @type {string[]} */ answers, machine = small) => {
    const { baseUrl, seen } = await modelServer(t, { probe: OMLX, key: "k", ...options });
    const dir = agentFolder(), talk = script(["1", "k", ...answers]);
    const stopped = await setup({ agentDir: dir, templates, io: talk.io, machine, servers: only("omlx", baseUrl) }).then(() => false, error => { assert.ok(error instanceof SetupStopped); return true; });
    return { stopped, text: talk.text(), downloads: asked(seen), model: json(dir, "settings.json").defaultModel };
  };
  const done = await run({ downloads: [{ status: "downloading", progress: 41.7, total_size: 4.4e9, eta_seconds: 61 }, { status: "completed" }] }, [""]);
  assert.equal(done.model, id);
  assert.deepEqual(done.downloads, [{ url: "/admin/api/hf/download", key: "Bearer k", body: { repo_id: repo } }]);
  assert.match(done.text, /1\. Download the suggested jongstra\/Spark[^\n]* \(4\.4 GB\)\n +2\. Look again[^]*41% of 4\.4 GB, about 2 min left[^]*It works/);
  // Models that are there come first, so Enter never downloads instead of using one.
  const other = await run({ models: [{ id: "mine" }], downloads: [{ status: "completed" }] }, [""]);
  assert.deepEqual([other.model, other.downloads], ["mine", []]);
  assert.match(other.text, /1\. mine\n +2\. Download the suggested/);
  // What oMLX says went wrong is shown, and the choice comes back.
  const full = await run({ downloads: [{ status: "failed", error: "Not enough\n free space\u001b[2J" }] }, ["1"]);
  assert.match(full.text, /did not finish the download: Not enough free space(?!\u001b)[^]*Models > Downloader[^]*1\. Download the suggested/);
  assert.equal(full.stopped, true);
  // An oMLX without these routes, and a machine whose memory says nothing about the server.
  assert.match((await run({}, ["1"])).text, /did not finish the download: HTTP 404[^]*Models > Downloader/);
  assert.doesNotMatch((await run({}, [], LINUX)).text, /\d\. Download/);
  // The uncensored suggestion says so here too, with the regular one beside it.
  assert.match((await run({}, [], MAC)).text, /1\. Download the suggested jongstra\/Muse-Glimmer[^\n]*uncensored: [^\n]*\n +2\. Download Shiftedx\/[^\n]*regular/);
});

test("an M1 or M2 gets the Float16 tip, only for a BF16 model in the oMLX on that Mac", { skip }, async t => {
  assert.deepEqual(["Apple M1", "Apple M2 Ultra", "Apple M3 Max", "Apple M10", "Intel(R) Core(TM) i7", ""].map(emulatesBf16), [true, true, false, false, false, false]);
  const tip = async (/** @type {string} */ id, machine = { ...MAC, emulatesBf16: true }) => {
    const { baseUrl } = await modelServer(t, { probe: OMLX, models: [{ id }] });
    const run = script(["1", "1"]);
    await setup({ agentDir: agentFolder(), templates, io: run.io, machine, servers: only("omlx", baseUrl) });
    return /Float16 Activations/.test(run.text());
  };
  for (const { repo, bf16 } of MODELS.filter(({ server }) => server === "omlx")) assert.equal(await tip(repo.split("/")[1]), Boolean(bf16), repo);
  assert.equal(await tip("Other-7B"), false);
  assert.equal(await tip("Muse-Glimmer-1.5-30B-Uncensored-QAD-Q4-MLX", MAC), false, "an M3 runs BF16 itself");
  assert.equal(await tip("Muse-Glimmer-1.5-30B-Uncensored-QAD-Q4-MLX", { ...LINUX, emulatesBf16: true }), false, "oMLX runs somewhere else");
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
  assert.match(await stops("http://127.0.0.1:1/v1", ["1", "", "q"]), /oMLX is not running[^]*create an API key[^]*Pion offers to download a model[^]*Still no answer/);
  // Nor may a second Unsloth take the next port, where Pion does not look.
  assert.match(await stops("http://127.0.0.1:1/v1", ["2", "q"]), /answer n when it asks to start[^]*unsloth run --model peculiar-ragdoll\/Sharp-Spark-X2\.6-4B-GGUF:Q6_K_XL --disable-tools\n[^\n]*unsloth studio stop/);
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
  assert.equal(await outcome(call("read_file", '{"path":"./notes.txt"}')), null);
  assert.match((await outcome(call("read_file.read_file")))?.text ?? "", /cannot use \(read_file\.read_file\)/);
  for (const args of [{}, { path: ["notes.txt"] }, { path: "notes.txt.bak" }, { path: "notes.txt", extra: true }]) {
    assert.match((await outcome(call("read_file", JSON.stringify(args))))?.text ?? "", /cannot use/);
  }
  const down = await checkToolCall({ id: "s", baseUrl: "http://127.0.0.1:1/v1" }, { id: "m" }, "k");
  assert.equal(down?.kind, "request");
  assert.match(down?.text ?? "", /The request failed/);
});

test("the setup probe respects model and provider reply limits", { skip }, async t => {
  const { baseUrl, seen } = await modelServer(t, {});
  const server = { id: "s", baseUrl }, model = { id: "m", maxTokens: 512 };
  assert.equal(await checkToolCall(server, model, "k"), null);
  assert.equal(await checkToolCall({ ...server, maxTokens: 256 }, model, "k"), null);
  assert.equal(await checkToolCall(server, { id: "m" }, "k"), null);
  assert.deepEqual(seen.map(({ body }) => body.max_completion_tokens ?? body.max_tokens), [512, 256, 8192]);
});

test("a new address needs consent before resolving or sending a matching key", { skip }, async t => {
  const { baseUrl, seen } = await modelServer(t, { models: [{ id: "m" }] });
  const previous = process.env.NEW_WORK_API_KEY;
  t.after(() => {
    if (previous === undefined) delete process.env.NEW_WORK_API_KEY;
    else process.env.NEW_WORK_API_KEY = previous;
  });
  process.env.NEW_WORK_API_KEY = "fixture-env";
  for (const id of ["orphan", "new-work"]) {
    const dir = agentFolder(), marker = join(dir, "resolved");
    const config = { agentDir: dir, templates, machine: LINUX, servers: [] };
    writeFileSync(join(dir, "auth.json"), JSON.stringify({ orphan: { type: "api_key", key: `!touch '${marker}'; echo fixture-key` } }));
    const before = contents(dir);
    const cancel = script(["1", baseUrl, id, "q"]);
    await assert.rejects(setup({ ...config, io: cancel.io }), SetupStopped);
    assert.ok(cancel.text().includes(baseUrl));
    assert.match(cancel.text(), id === "orphan" ? /auth\.json/ : /NEW_WORK_API_KEY/);
    assert.doesNotMatch(cancel.text(), /fixture-(key|env)/);
    assert.equal(existsSync(marker), false);
    assert.equal(seen.length, 0);
    assert.deepEqual(contents(dir), before);
    const rename = script(["1", baseUrl, id, "", "separate", "q"]);
    await assert.rejects(setup({ ...config, io: rename.io }), SetupStopped);
    assert.ok(seen.length && seen.every(r => !r.key || r.key === "Bearer unused"));
    assert.equal(existsSync(marker), false);
    seen.length = 0;
    const allow = script(["1", baseUrl, id, "2", "1"]);
    await setup({ ...config, io: allow.io });
    assert.equal(seen[0]?.key, id === "orphan" ? "Bearer fixture-key" : "Bearer fixture-env");
    assert.doesNotMatch(allow.text(), /fixture-(key|env)/);
    assert.equal(json(dir, "settings.json").defaultProvider, id);
    seen.length = 0;
  }
});

test("a changed address, key, model or damaged file wins over a slow setup", { skip }, async t => {
  const { baseUrl } = await modelServer(t, { models: [{ id: "m" }] });
  for (const [file, text] of [
    ["models.json", JSON.stringify({ providers: { office: { baseUrl: baseUrl + "/other" } } })],
    ["auth.json", JSON.stringify({ office: { type: "api_key", key: "replacement" } })],
    ["settings.json", JSON.stringify({ defaultModel: "another" })],
    ["settings.json", "{"], ["auth.json", "{"], ["settings.json", "null"], ["auth.json", "null"],
  ]) {
    const dir = agentFolder(), run = script(["1", baseUrl, "1"]);
    writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { office: { baseUrl } } }));
    writeFileSync(join(dir, "settings.json"), "{}");
    const expected = contents(dir);
    expected[FILES.indexOf(file)] = text;
    const say = run.io.say;
    run.io.say = (...lines) => {
      if (lines.includes("It works.")) writeFileSync(join(dir, file), text);
      say(...lines);
    };
    await assert.rejects(setup({ agentDir: dir, templates, io: run.io, machine: MAC, servers: [] }), /changed during setup|not valid JSON/);
    assert.doesNotMatch(run.text(), /Saved\./);
    assert.deepEqual(contents(dir), expected);
  }
});

test("invalid settings on a fresh install are reported before replacing the template", { skip }, async t => {
  const { baseUrl } = await modelServer(t, { probe: OMLX, models: [{ id: "m" }] });
  const servers = only("omlx", baseUrl);
  for (const name of ["settings.json", "auth.json"]) {
    const dir = agentFolder(MAC, servers), run = script(["1", "1"]);
    const say = run.io.say;
    run.io.say = (...lines) => {
      if (lines.includes("It works.")) writeFileSync(join(dir, name), "null");
      say(...lines);
    };
    await assert.rejects(setup({ agentDir: dir, templates, io: run.io, machine: MAC, servers }), /not valid JSON/);
    assert.equal(json(dir, name), null);
    assert.doesNotMatch(run.text(), /Saved\./);
  }
});

test("another address gets a name of its own, or the one it already has", { skip }, async t => {
  const { baseUrl } = await modelServer(t, { models: [{ id: "m" }] });
  const dir = agentFolder(), servers = only("omlx", "http://127.0.0.1:1/v1");
  writeFileSync(join(dir, "models.json"), '{ "providers": { "work": { "baseUrl": "https://models.example/v1" } } }');
  const run = script(["4", "nonsense address", baseUrl, "WORK", "a/b", "office", "1"]);
  await setup({ agentDir: dir, templates, io: run.io, machine: MAC, servers });
  assert.match(run.text(), /HTTP or HTTPS address/);
  assert.deepEqual(run.left, []);
  assert.deepEqual(loadEndpoints(dir).map(({ id }) => id), ["office", "work"]);
  assert.equal(json(dir, "settings.json").defaultProvider, "office");
  await setup({ agentDir: dir, templates, io: script(["4", baseUrl.replace("127.0.0.1", "localhost"), "1"]).io, machine: MAC, servers });
  assert.deepEqual(loadEndpoints(dir).map(({ id }) => id), ["office", "work"]);
});

test("setup respects a custom provider's metadata opt-out and keeps it on save", { skip }, async t => {
  const { baseUrl, seen } = await modelServer(t, { models: [{ id: "m" }] });
  const dir = agentFolder();
  const providers = { office: { baseUrl, lmStudioMetadata: false } };
  writeFileSync(join(dir, "models.json"), JSON.stringify({ providers }));
  await setup({ agentDir: dir, templates, io: script(["1", baseUrl, "1", "1"]).io, machine: MAC, servers: [] });
  assert.deepEqual(seen.map(call => call.url), ["/v1/models", "/v1/chat/completions"]);
  assert.deepEqual(json(dir, "models.json").providers, providers);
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
