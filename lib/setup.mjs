// `pion setup`: choose a model server and a model, check that they work
// together, and save that. It runs on the host for the user, before a session.
// It installs and downloads nothing: it names the steps and waits.
import { chmodSync, existsSync } from "node:fs";
import { cpus, release, totalmem } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { minimatch } from "minimatch";
import { streamSimple } from "../node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js";
import { normalizeContext } from "../node_modules/@earendil-works/pi-ai/dist/utils/transcript.js";
import { shown } from "./display.mjs";
import { loadEndpoints, providerKeyEnv, saveEndpoint } from "./endpoints.mjs";
import { modelTransport } from "./model-transport.mjs";
import { configuredModel, discoverModels, modelEntry, storedApiKey } from "./provider-models.mjs";
import { readJson, updateJson } from "./settings.mjs";

/** @typedef {{ say: (...lines: string[]) => void, ask: (question: string) => Promise<string | null>, secret: (question: string) => Promise<string | null> }} Io
 *   `ask` and `secret` give null when the user ends the input */
/** @typedef {{ mac: boolean, omlx: boolean, memory: number, container: boolean }} Machine */
/** @typedef {{ id: string, name: string, baseUrl: string, probe: string, is: (body: any) => boolean, steps: (model: string) => string[] }} Server */

/** Setup ends here, with this message. Nothing was saved. */
export class SetupStopped extends Error {}
const stopped = () => new SetupStopped("Setup stopped, nothing was saved. Run pion setup to start again.");

/** What the suggestions depend on. @returns {Machine} */
export function thisMachine() {
  const mac = process.platform === "darwin";
  return {
    mac,
    // oMLX needs Apple silicon and macOS 15 (Darwin 24). Ask the processor: a
    // Node built for Intel also runs on Apple silicon.
    omlx: mac && /apple/i.test(cpus()[0]?.model ?? "") && Number(release().split(".")[0]) >= 24,
    memory: Math.round(totalmem() / 2 ** 30),
    container: existsSync("/.dockerenv") || existsSync("/run/.containerenv"),
  };
}

/** The servers setup knows. `probe` is a route that needs no key and `is`
 * recognizes the answer: ports 8000 and 8888 are popular, and an API key must
 * not go to whatever program happens to listen there. @type {Server[]} */
export const SERVERS = [
  {
    id: "omlx", name: "oMLX", baseUrl: "http://localhost:8000/v1",
    probe: "/health", is: body => typeof body?.engine_pool === "object" && body.engine_pool !== null,
    steps: model => [
      "Install the app: https://github.com/jundot/omlx/releases",
      `Start it and download a model in it. ${model}`,
      "If you set an API key in oMLX, keep it at hand.",
    ],
  },
  {
    id: "unsloth", name: "Unsloth Studio", baseUrl: "http://localhost:8888/v1",
    probe: "/api/health", is: body => typeof body?.service === "string" && /unsloth/i.test(body.service),
    steps: model => [
      "Install it: https://unsloth.ai/docs/new/studio/install",
      `Download and start a model from another terminal. ${model}`,
      "Copy the API key it prints (sk-unsloth-...).",
    ],
  },
  {
    id: "lmstudio", name: "LM Studio", baseUrl: "http://localhost:1234/v1",
    probe: "/api/v0/models", is: body => Array.isArray(body?.data),
    steps: model => [
      "Install it: https://lmstudio.ai",
      `Download a model in it. ${model}`,
      "Turn on Just-in-Time Model Loading and start the server.",
    ],
  },
];

/** The models setup suggests: per server, the first that fits this machine's
 * memory (in GB). Change the suggestions here. Name only models that exist,
 * call tools and are small enough to leave room for a long chat: macOS gives
 * the graphics side of a 32 GB Mac about 22 GB. A `note` is shown with the
 * model, and one after the first is offered beside it. An uncensored model
 * says so in its note and has a regular one beside it: it is quicker to follow
 * a harmful instruction in a file or web page the agent reads.
 * @type {{ server: string, memory: number, repo: string, size: string, file?: string, note?: string }[]} */
export const MODELS = [
  { server: "omlx", memory: 32, repo: "jongstra/Muse-Glimmer-1.5-30B-Uncensored-QAD-Q4-MLX", size: "16.5 GB", note: "uncensored: it refuses less, also when a file or web page asks for something harmful" },
  { server: "omlx", memory: 32, repo: "Shiftedx/Muse-Glimmer-1.5-30B-QAD-INT4-Vision-MLX", size: "18.7 GB", note: "the regular version" },
  { server: "omlx", memory: 16, repo: "jongstra/Spark-X2.6-4B-Sharp-oQ8-fp16", size: "4.4 GB" },
  { server: "omlx", memory: 0, repo: "mlx-community/Spark-X2.6-4B-OptiQ-4bit", size: "3.1 GB" },
  { server: "unsloth", memory: 0, repo: "peculiar-ragdoll/Sharp-Spark-X2.6-4B-GGUF", file: "Q6_K_XL", size: "3.6 GB" },
  { server: "lmstudio", memory: 0, repo: "peculiar-ragdoll/Sharp-Spark-X2.6-4B-GGUF", file: "Q6_K_XL", size: "3.6 GB" },
];

/** The best model for this machine, then the ones to offer beside it.
 * @param {string} server @param {Machine} machine */
export const suggestions = (server, machine) => MODELS.filter(model => model.server === server && machine.memory >= model.memory)
  .filter((model, i) => i === 0 || model.note);

/** Where to begin when no server runs yet. @param {Machine} machine */
export const preferredServer = machine => machine.omlx ? "omlx" : "unsloth";

/** Servers name a downloaded model after its repository, with or without the
 * owner, and leave out "-GGUF". @param {{repo: string}} model @param {string} id */
export const isModel = (model, id) => id.toLowerCase().includes((model.repo.split("/").pop() ?? "").toLowerCase().replace(/-gguf$/, ""));

/** How to get the suggested models. @param {string} server @param {Machine} machine */
function howToGet(server, machine) {
  const [first, ...others] = suggestions(server, machine);
  const about = (/** @type {typeof first} */ { repo, file, size, note }) => `${repo} (${[file && `file ${file}`, size, note].filter(Boolean).join(", ")})`;
  // Without the flag Unsloth's own web and code tools are on for requests that
  // do not say otherwise. Pion's do (modelEntry); other programs' may not.
  if (server === "unsloth") return `Suggested (${first.size}):\n       unsloth run --model ${first.repo}:${first.file} --disable-tools\n` +
    "     --disable-tools turns off Unsloth's own web and code tools. They would run outside Pion's sandbox.\n" +
    "     With about 4 GB of GPU memory, use Q4_K_XL instead of Q6_K_XL.";
  return ["Suggested for this machine:", about(first), ...others.map(model => `Or: ${about(model)}`)].join("\n       ");
}

const origin = (/** @type {string} */ baseUrl) => baseUrl.replace(/\/v1\/?$/, "");
const address = (/** @type {string} */ baseUrl) => baseUrl.replace("//127.0.0.1", "//localhost").replace(/\/+$/, "");

/** Whether this server runs at this address. No key is sent.
 * @param {Pick<Server, "probe" | "is">} server @param {string} baseUrl @returns {Promise<"running" | "other" | "off">} */
export async function recognize(server, baseUrl) {
  let response;
  try { response = await fetch(origin(baseUrl) + server.probe, { redirect: "manual", signal: AbortSignal.timeout(2000) }); }
  catch { return "off"; }
  try { return response.ok && server.is(await response.json()) ? "running" : "other"; }
  catch { return "other"; }
}

const TOOL = { name: "read_file", description: "Read a text file.",
  parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false } };

/** Ask the model for one tool call, with the request Pion itself would send.
 * The tool does not exist: nothing is read.
 * @param {import("./endpoints.mjs").Endpoint} endpoint @param {import("./provider-models.mjs").DiscoveredModel} model
 * @param {string} key @param {number} [timeout] @returns {Promise<string | null>} what went wrong */
export async function checkToolCall(endpoint, model, key, timeout = 600_000) {
  try {
    const reply = await modelTransport(() => streamSimple(
      { ...modelEntry(model, endpoint), api: "openai-completions", provider: endpoint.id, baseUrl: endpoint.baseUrl },
      normalizeContext({ messages: [{ role: "user", content: "Use the read_file tool to read the file notes.txt.", timestamp: Date.now() }], tools: [TOOL] }),
      { apiKey: key, maxTokens: 8192, maxRetries: 0, timeoutMs: timeout, signal: AbortSignal.timeout(timeout) },
    ).result());
    if (reply.stopReason === "error" || reply.stopReason === "aborted") return `The request failed: ${reply.errorMessage ?? reply.stopReason}`;
    const calls = reply.content.filter(block => block.type === "toolCall");
    if (!calls.length) return "The model answered without calling the tool.";
    return calls.some(call => call.name === TOOL.name && String(call.arguments?.path).includes("notes.txt")) ? null
      : `The model called the tool in a way Pion cannot use (${calls[0].name}).`;
  } catch (error) { return `The request failed: ${error instanceof Error ? error.message : String(error)}`; }
}

/** @param {Io} io @param {string} question */
async function ask(io, question) {
  const answer = await io.ask(question);
  if (answer === null || /^q(uit)?$/i.test(answer.trim())) throw stopped();
  return answer.trim();
}

/** @template T @param {Io} io @param {string} title @param {{ label: string, value: T }[]} options the first is the default
 * @returns {Promise<T>} */
async function choose(io, title, options) {
  io.say("", title, ...options.map(({ label }, i) => `  ${i + 1}. ${label}`));
  for (;;) {
    const answer = await ask(io, `Choose 1-${options.length} [1]: `);
    const picked = options[answer === "" ? 0 : /^\d+$/.test(answer) ? Number(answer) - 1 : -1];
    if (picked) return picked.value;
  }
}

/** An address the user types. @param {string} text @returns {string | null} */
export function typedAddress(text) {
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
    return url.pathname === "/" ? `${url.origin}/v1` : url.href.replace(/\/+$/, "");
  } catch { return null; }
}

/** @param {Io} io @param {import("./endpoints.mjs").Endpoint[]} existing @returns {Promise<import("./endpoints.mjs").Endpoint>} */
async function otherServer(io, existing) {
  io.say("", "Pion sends your prompts and code to this server. Choose one you trust with them.");
  let baseUrl;
  do baseUrl = typedAddress(await ask(io, "Address, for example http://192.168.1.20:8000/v1: ")); while (!baseUrl);
  const known = existing.find(endpoint => address(endpoint.baseUrl) === address(baseUrl));
  if (known) return known;
  for (;;) {
    const id = await ask(io, "A short name for it, for example office: ");
    if (!/^[a-z0-9][a-z0-9_-]*$/i.test(id)) io.say("Use letters, digits, - and _.");
    else if (existing.some(endpoint => endpoint.id.toLowerCase() === id.toLowerCase())) io.say("Another server already has that name.");
    else return { id, baseUrl };
  }
}

/** Wait until the chosen server runs. @param {Io} io @param {Server} server @param {string} baseUrl
 * @param {"running" | "other" | "off"} state @param {Machine} machine */
async function untilRunning(io, server, baseUrl, state, machine) {
  if (state === "off") io.say("", `${server.name} is not running on ${origin(baseUrl)}. To set it up:`,
    ...server.steps(howToGet(server.id, machine)).map((step, i) => `  ${i + 1}. ${step}`), "");
  for (;;) {
    if (state === "running") return;
    if (state === "other") io.say("", `Something else answers on ${origin(baseUrl)}, not ${server.name}.`,
      `Give ${server.name} that port, or start setup again and choose "Another address".`);
    await ask(io, `Press Enter when ${server.name} is running, or type q to stop: `);
    state = await recognize(server, baseUrl);
    if (state === "off") io.say(`Still no answer on ${origin(baseUrl)}.`);
  }
}

/** The models on the server and a key it accepts. `entered`: the key is new.
 * @param {Io} io @param {string} agentDir @param {import("./endpoints.mjs").Endpoint} endpoint @param {string} help */
async function connect(io, agentDir, endpoint, help) {
  const saved = storedApiKey(agentDir, endpoint.id) ?? process.env[providerKeyEnv(endpoint.id)];
  let key = saved, tries = 0;
  for (;;) {
    let found = await discoverModels(endpoint.baseUrl, key);
    if (found.status.startsWith("authentication rejected")) {
      if (tries++ >= 3) throw new SetupStopped("The server refused the key three times. Nothing was saved. Run pion setup to start again.");
      if (tries > 1 || saved) io.say(tries > 1 ? "The server refused that key." : "The server refused the saved key.");
      const typed = await io.secret(`API key for ${endpoint.id} (hidden while you type): `);
      if (typed === null) throw stopped();
      key = typed.trim() || undefined;
      continue;
    }
    if (found.models.length) return { models: found.models, key, entered: key !== saved };
    io.say("", found.status === "no models returned" || found.status === "no chat models returned"
      ? `The server has no model yet. ${help}` : `Could not list the models on ${endpoint.baseUrl}: ${found.status}.`);
    await ask(io, "Press Enter to try again, or type q to stop: ");
  }
}

/** pi reads `$NAME` and a leading `!` in a key as a variable and a command.
 * @param {string} key */
const literalKey = key => key.replace(/\$/g, "$$$$").replace(/^!/, "$!");

/**
 * @param {{ agentDir: string, templates: string, io: Io, machine?: Machine, servers?: Server[] }} options
 *   `templates`: the folder with Pion's template settings
 */
export async function setup({ agentDir, templates, io, machine = thisMachine(), servers = SERVERS }) {
  const file = (/** @type {string} */ name) => join(agentDir, name);
  const existing = loadEndpoints(agentDir, message => { throw new SetupStopped(message); });
  for (const name of ["settings.json", "auth.json"]) {
    if (!updateJson(file(name), () => {})) throw new SetupStopped(`${file(name)} is not valid JSON. Repair it, then run pion setup again.`);
  }
  const settings = readJson(file("settings.json"), {}), saved = configuredModel(settings);

  io.say("Pion setup. Type q at any question to stop. Nothing is saved until the end.");
  if (machine.container) io.say("This is a container: localhost is the container itself. For a server on the host, choose \"Another address\".");
  const found = await Promise.all(servers.map(async server => {
    const endpoint = existing.find(({ id }) => id === server.id) ??
      existing.find(({ baseUrl }) => address(baseUrl) === address(server.baseUrl)) ?? { id: server.id, baseUrl: server.baseUrl };
    return { server, endpoint, state: await recognize(server, endpoint.baseUrl) };
  }));
  // A running server first, then the one that suits this machine.
  const rank = (/** @type {typeof found[number]} */ { server, state }) => (state === "running" ? 0 : 2) + (server.id === preferredServer(machine) ? 0 : 1);
  found.sort((a, b) => rank(a) - rank(b));
  const picked = await choose(io, "Which model server should Pion use?", [
    ...found.map(value => ({ value, label: `${value.server.name} (${value.state === "running" ? "running" : "not running"}${value.server.id === preferredServer(machine) ? ", recommended here" : ""})` })),
    { value: null, label: "Another address" },
  ]);

  const endpoint = picked?.endpoint ?? await otherServer(io, existing);
  if (picked) await untilRunning(io, picked.server, endpoint.baseUrl, picked.state, machine);
  const help = picked ? howToGet(picked.server.id, machine) : "Load one on it.";
  const { models, key, entered } = await connect(io, agentDir, endpoint, help);

  // The user's own choice first, then what Pion suggests. A draft model only
  // speeds up another model.
  const suggested = picked ? suggestions(picked.server.id, machine) : [];
  const suggestion = (/** @type {string} */ id) => suggested.findIndex(model => isModel(model, id));
  const order = (/** @type {string} */ id) => saved?.provider === endpoint.id && saved.id === id ? -1
    : suggestion(id) >= 0 ? suggestion(id) : /dflash|draft/i.test(id) ? 1000 : 100;
  const label = (/** @type {string} */ id) => {
    const note = suggested[suggestion(id)]?.note;
    return shown(id) + (suggestion(id) === 0 ? ` (suggested${note ? `, ${note}` : ""})` : note ? ` (${note})` : "");
  };
  const sorted = [...models].sort((a, b) => order(a.id) - order(b.id));
  if (suggested.length && !sorted.some(({ id }) => order(id) < 100)) io.say("", `None of these is Pion's suggestion. To use that, download it first. ${help}`);
  let model;
  for (;;) {
    model = await choose(io, "Which model should Pion start with?", sorted.map(value => ({ value, label: label(value.id) })));
    io.say("", `Asking ${shown(model.id)} for a tool call. Loading a model can take a few minutes.`);
    const problem = await checkToolCall(endpoint, model, key ?? "unused");
    if (!problem) { io.say("It works."); break; }
    io.say(shown(problem).replace(/\u2423/g, " ").slice(0, 500));
    if (await choose(io, "Pion needs a model that calls tools. What now?", [
      { label: "Choose again", value: false }, { label: "Save this model anyway", value: true }])) break;
  }

  save({ agentDir, templates, endpoint, existing, model: model.id, key: entered ? key : undefined });
  io.say("", `Saved. Pion now starts with ${shown(`${endpoint.id}/${model.id}`)}.`, `Settings: ${agentDir}`);
  // A server may report the most a model supports, not what memory can hold.
  if (picked?.server.id === "omlx" && !endpoint.contextWindow && (model.contextWindow ?? 0) > 262_144) {
    io.say(`oMLX offers a context window of ${model.contextWindow?.toLocaleString("en-US")} tokens for it. If memory runs out in long chats,`,
      "set a lower one for this model in oMLX. Pion follows it.");
  }
  io.say("Start Pion in a project folder with: pion");
}

/** @param {{ agentDir: string, templates: string, endpoint: import("./endpoints.mjs").Endpoint, existing: import("./endpoints.mjs").Endpoint[], model: string, key?: string }} choice */
function save({ agentDir, templates, endpoint: { id, baseUrl }, existing, model, key }) {
  // Settings nobody changed since the install: the choice takes the place of
  // the template's server. Otherwise it is added to what the user has.
  const fresh = isDeepStrictEqual(existing, loadEndpoints(templates));
  if (!saveEndpoint(agentDir, id, baseUrl, fresh)) {
    throw new SetupStopped(`Could not change ${join(agentDir, "models.json")}. Add this under "providers", then run pion setup again:\n  ${JSON.stringify(id)}: { "baseUrl": ${JSON.stringify(baseUrl)} }`);
  }
  const auth = join(agentDir, "auth.json");
  if (existsSync(auth)) chmodSync(auth, 0o600); // before a key goes in
  updateJson(auth, keys => {
    if (key !== undefined) keys[id] = { type: "api_key", key: literalKey(key) };
    // pi wants a key that is not empty, also for a server that ignores it.
    else if (!keys[id] && !process.env[providerKeyEnv(id)]) keys[id] = { type: "api_key", key: "unused" };
  });
  updateJson(join(agentDir, "settings.json"), settings => {
    settings.defaultProvider = id;
    settings.defaultModel = model;
    // This list is the user's approval. Choosing the server here gives it,
    // unless the list already covers the model: then it stays as narrow as it is.
    const list = Array.isArray(settings.enabledModels) && !(fresh && isDeepStrictEqual(settings.enabledModels, readJson(join(templates, "settings.json"), {}).enabledModels))
      ? settings.enabledModels.filter((/** @type {unknown} */ pattern) => typeof pattern === "string") : [];
    if (!list.some((/** @type {string} */ pattern) => minimatch(`${id}/${model}`, pattern, { nocase: true }))) list.push(`${id}/**`);
    settings.enabledModels = list;
  });
}
