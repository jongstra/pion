// `pion setup`: choose a model server and a model, check that they work
// together, and save that. It runs on the host for the user, before a session.
// It installs nothing: it names the steps and waits. The one thing it downloads
// is a suggested model the user picks, through the oMLX on the same machine.
// The servers and the suggestions themselves are in model-servers.mjs.
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isLoopbackHost } from "./address.mjs";
import { seedConfig } from "./config-home.mjs";
import { shown } from "./display.mjs";
import { endpointUrl, loadEndpoints, providerKeyEnv, saveEndpoint } from "./endpoints.mjs";
import { MODELS, SERVERS, about, address, download, howToGet, isModel, origin, preferredServer, recognize, suggestions, thisMachine } from "./model-servers.mjs";
import { acceptsImages, canSend, configuredModel, discoverModels } from "./provider-models.mjs";
import { resolveApiKey } from "./pi-credentials.mjs";
import { withProfileLock } from "./profile-lock.mjs";
import { settingsRecord, updateJson } from "./settings.mjs";

/** @typedef {import("./model-servers.mjs").Machine} Machine */
/** @typedef {import("./model-servers.mjs").Server} Server */
/** @typedef {{ say: (...lines: string[]) => void, ask: (question: string) => Promise<string | null>, secret: (question: string) => Promise<string | null>, progress: (line: string) => void }} Io
 *   `ask` and `secret` give null when the user ends the input. `progress` replaces its own last line */
/** Setup ends here, with this message. Nothing was saved. */
export class SetupStopped extends Error {}
const stopped = () => new SetupStopped("Setup stopped, nothing was saved. Run pion setup to start again.");

/** A server's message, safe and short enough to print. @param {string} text @param {string} [key] */
const plain = (text, key) => shown((key ? text.replaceAll(key, "[hidden]") : text).replace(/\s+/g, " ")).replace(/\u2423/g, " ").slice(0, 500);

/** @param {Io} io @param {string} question @param {boolean} [hidden] */
async function ask(io, question, hidden = false) {
  const answer = await (hidden ? io.secret(question) : io.ask(question));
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
  const url = endpointUrl(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`);
  if (!url) return null;
  return url.pathname === "/" ? `${url.origin}/v1` : url.href.replace(/\/+$/, "");
}

/** @param {Io} io @param {import("./endpoints.mjs").Endpoint[]} existing @returns {Promise<import("./endpoints.mjs").Endpoint>} */
async function otherServer(io, existing) {
  io.say("", "Pion sends your prompts and code to this server. Choose one you trust with them.");
  let baseUrl;
  do {
    baseUrl = typedAddress(await ask(io, "Address, for example http://192.168.1.20:8000/v1: "));
    if (!baseUrl) io.say("Enter an HTTP or HTTPS address without credentials, a query or a fragment.");
  } while (!baseUrl);
  const known = existing.find(endpoint => address(endpoint.baseUrl) === address(baseUrl));
  return known ?? nameServer(io, existing, baseUrl);
}

/** @param {Io} io @param {import("./endpoints.mjs").Endpoint[]} existing @param {string} baseUrl */
async function nameServer(io, existing, baseUrl) {
  for (;;) {
    const id = await ask(io, "A short name for it, for example office: ");
    if (!/^[a-z0-9][a-z0-9_-]*$/i.test(id)) io.say("Use letters, digits, - and _.");
    else if (existing.some(endpoint => endpoint.id.toLowerCase() === id.toLowerCase())) io.say("Another server already has that name.");
    else return { id, baseUrl };
  }
}

/** Wait until the chosen server runs. @param {Io} io @param {Server} server @param {string} baseUrl
 * @param {"running" | "other" | "off"} state @param {string} help */
async function untilRunning(io, server, baseUrl, state, help) {
  if (state === "off") io.say("", `${server.name} is not running on ${origin(baseUrl)}. To set it up:`,
    ...server.steps(help).map((step, i) => `  ${i + 1}. ${step}`), "");
  for (;;) {
    if (state === "running") return;
    if (state === "other") io.say("", `Something else answers on ${origin(baseUrl)}, not ${server.name}.`,
      `Give ${server.name} that port, or start setup again and choose "Another address".`);
    await ask(io, `Press Enter when ${server.name} is running, or type q to stop: `);
    state = await recognize(server, baseUrl);
    if (state === "off") io.say(`Still no answer on ${origin(baseUrl)}.`);
  }
}

/** @param {Io} io @param {string} id @returns {Promise<string>} */
async function typedKey(io, id) {
  for (;;) {
    const typed = await ask(io, `API key for ${id} (hidden, Enter replaces the key with "unused" on save): `, true);
    // Test the same placeholder Pi will use on restart. Undefined at save
    // means leave the existing credential (including an environment key) alone.
    if (!typed) return "unused";
    if (canSend(typed)) return typed;
    io.say("That key has a character that an API key cannot have. Copy it again.");
  }
}

/** The models on the server and a key it accepts.
 * @param {Io} io @param {import("./endpoints.mjs").Endpoint} endpoint @param {string | undefined} saved the key Pion has
 * @param {string} help how to get a model, or "" when setup itself can @param {Server} [server] */
async function connect(io, endpoint, saved, help, server) {
  // Use the recognized server even if renamed. A shorter startup timeout
  // for a secondary provider should not prevent configuring it here.
  const target = { ...endpoint, id: server?.id ?? endpoint.id, discoveryTimeoutMs: undefined };
  let key = saved, tries = 0;
  for (;;) {
    const found = await discoverModels(target, key);
    if (found.code === "refused" || found.code === "bad-key") {
      if (tries++ >= 3) throw new SetupStopped("No key worked in three tries. Nothing was saved. Run pion setup to start again.");
      io.say(!key ? `The server asks for an API key.${server?.key ? ` ${server.key}` : ""}`
        : found.code === "bad-key" ? "The saved key has a character that an API key cannot have."
          : `The server refused ${key === saved ? "the saved" : "that"} key.`);
      key = await typedKey(io, endpoint.id);
      continue;
    }
    if (found.models.length || found.code === "empty" && !help) return { models: found.models, key };
    io.say("", found.code === "empty" ? `The server has no model yet. ${help}` : `Could not list the models on ${endpoint.baseUrl}: ${found.status}.`);
    await ask(io, "Press Enter to try again, or type q to stop: ");
  }
}

/** pi reads `$NAME` and a leading `!` in a key as a variable and a command.
 * @param {string} key */
const literalKey = key => key.replace(/\$/g, "$$$$").replace(/^!/, "$!");

/** @param {string} path @returns {Record<string, any>} */
function setupFile(path) {
  const parsed = settingsRecord(path);
  if (!parsed) throw new SetupStopped(`${path} is not valid JSON. Repair it, then run pion setup again.`);
  return parsed.value;
}

/**
 * @param {{ agentDir: string, templates: string, io: Io, machine?: Machine, servers?: Server[] }} options
 *   `templates`: the folder with Pion's template settings
 */
export async function setup({ agentDir, templates, io, machine = thisMachine(), servers = SERVERS }) {
  const file = (/** @type {string} */ name) => join(agentDir, name);
  const inputs = () => ({
    existing: loadEndpoints(agentDir, message => { throw new SetupStopped(message); }),
    settings: setupFile(file("settings.json")), auth: setupFile(file("auth.json")),
  });
  const { existing, settings, auth } = withProfileLock(file("settings.json"), inputs);
  const saved = configuredModel(settings);

  io.say("Pion setup. Type q at any question to stop. Nothing is saved until the end.");
  if (machine.container) io.say("This is a container: localhost is the container itself. For a server on the host, choose \"Another address\".");
  const found = await Promise.all(servers.map(async server => {
    const endpoint = existing.find(({ id }) => id === server.id) ??
      existing.find(({ baseUrl }) => address(baseUrl) === address(server.baseUrl)) ?? { id: server.id, baseUrl: server.baseUrl };
    return { server, endpoint, state: await recognize(server, endpoint.baseUrl) };
  }));
  // oMLX needs Apple silicon and macOS 15: offer it elsewhere only if it is there.
  const offered = found.filter(({ server, state }) => server.id !== "omlx" || machine.omlx || state === "running" || existing.some(({ id }) => id === "omlx"));
  // A running server first, then the one that suits this machine.
  const rank = (/** @type {typeof found[number]} */ { server, state }) => (state === "running" ? 0 : 2) + (server.id === preferredServer(machine) ? 0 : 1);
  offered.sort((a, b) => rank(a) - rank(b));
  const picked = await choose(io, "Which model server should Pion use?", [
    ...offered.map(value => ({ value, label: `${value.server.name} (${value.state === "running" ? "running" : "not running"}${value.server.id === preferredServer(machine) ? ", recommended here" : ""})` })),
    { value: null, label: "Another address" },
  ]);

  let endpoint = picked?.endpoint ?? await otherServer(io, existing);
  const help = picked ? howToGet(picked.server.id, machine) : "Load one on it.";
  // Only on this machine: the suggestions follow its memory.
  const localOmlx = picked?.server.id === "omlx" && machine.omlx && isLoopbackHost(new URL(endpoint.baseUrl).hostname);
  if (picked) await untilRunning(io, picked.server, endpoint.baseUrl, picked.state, localOmlx ? "" : help);
  // A new name can match an orphaned key or share an environment variable
  // with another name. Ask before resolving a key command or sending a key.
  while (!existing.includes(endpoint)) {
    const { id, baseUrl } = endpoint, env = providerKeyEnv(id);
    const source = [auth[id]?.type === "api_key" && auth[id].key && "auth.json", process.env[env] && env].filter(Boolean).join(" or ");
    if (!source || await choose(io, `Use the API key from ${source} for ${shown(id)} at ${shown(baseUrl)}?`, [
      { label: "Choose a different short name", value: false },
      { label: "Use the existing key", value: true },
    ])) break;
    endpoint = await nameServer(io, existing, baseUrl);
  }
  const savedKey = resolveApiKey(auth[endpoint.id]) ?? process.env[providerKeyEnv(endpoint.id)];
  const list = (/** @type {string | undefined} */ key) => connect(io, endpoint, key, localOmlx ? "" : help, picked?.server);
  let { models, key } = await list(savedKey);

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
  const pickModel = async () => {
    for (;;) {
      const missing = models.some(({ id }) => order(id) < 100) ? [] : suggested;
      if (missing.length && !localOmlx) io.say("", `None of these is Pion's suggestion. To use that, download it first. ${help}`);
      // A model, or the repository to download one from.
      /** @type {{ label: string, value: typeof models[number] | string }[]} */
      const options = [
        ...[...models].sort((a, b) => order(a.id) - order(b.id)).map(value => ({ value, label: label(value.id) })),
        ...(localOmlx ? missing : []).map((model, i) => ({ value: model.repo, label: `Download ${i ? "" : "the suggested "}${about(model)}` })),
        ...(models.length ? [] : [{ value: "", label: "Look again, after I downloaded another one in oMLX" }]),
      ];
      const choice = await choose(io, "Which model should Pion start with?", options);
      if (typeof choice !== "string") return choice;
      if (choice) try { await download(io, endpoint.baseUrl, key, choice); }
      catch (error) { io.say(`oMLX did not finish the download: ${plain(error instanceof Error ? error.message : String(error), key)}`, `You can also do it yourself. ${help}`); }
      ({ models, key } = await list(key));
      const downloaded = choice && models.find(({ id }) => isModel({ repo: choice }, id));
      if (downloaded) return downloaded;
    }
  };
  let model = await pickModel();
  const { checkToolCall } = await import("./model-check.mjs");
  for (;;) {
    io.say("", `Asking ${shown(model.id)} for a tool call. Loading a model can take a few minutes.`);
    const problem = await checkToolCall(endpoint, model, key ?? "unused");
    if (!problem) { io.say("It works."); break; }
    io.say(plain(problem.text, problem.kind === "tools" ? key : undefined));
    // Some servers list their models to everyone and ask for the key only here.
    const next = await choose(io, problem.kind === "tools" ? "Pion needs a model that calls tools. What now?" : "What now?", [
      ...(problem.kind === "refused" ? [{ label: "Enter an API key", value: "key" }] : []),
      { label: "Choose again", value: "model" }, { label: "Save this model anyway", value: "save" }]);
    if (next === "save") break;
    if (next === "key") key = await typedKey(io, endpoint.id);
    else model = await pickModel();
  }

  const fresh = untouched(agentDir, templates, { machine, servers }, existing);
  const enabledModels = !fresh && Array.isArray(settings.enabledModels)
    ? settings.enabledModels.filter((/** @type {unknown} */ p) => typeof p === "string" && p.trim()) : [];
  const provider = endpoint.id;
  const all = provider + "/**";
  if (!enabledModels.length) enabledModels.push(all);
  else {
    // Match only the catalog already listed. A different configured provider
    // can own a prefix, but setup must never query it to check a model ID.
    const { modelRules, singleModelRule } = await import("./pi-models.mjs");
    const providers = new Set(existing.map(e => e.id));
    const known = providers.has(provider);
    const approved = modelRules(enabledModels, providers.add(provider))(models.map(({ id }) => ({ provider, id })));
    if (!approved({ provider, id: model.id })) {
      const exact = provider + "/" + model.id;
      enabledModels.push(known ? await choose(io, `${shown(exact)} is outside your approved models. What should Pion add?`, [
        { label: "Add this model ID", value: singleModelRule(provider, model.id) },
        { label: `Allow all models on ${shown(provider)}`, value: all },
      ]) : all);
    }
  }
  // Probes can take minutes. Keep prompts and network calls outside the
  // lock, then check the address, credential and model choice together.
  withProfileLock(file("settings.json"), () => {
    const now = inputs();
    if (!isDeepStrictEqual(now.settings.enabledModels, settings.enabledModels))
      throw new SetupStopped("The approved models changed during setup. Nothing was saved. Run pion setup again.");
    if (!isDeepStrictEqual(now.existing, existing) || !isDeepStrictEqual(now.auth[provider], auth[provider]) ||
        now.settings.defaultProvider !== settings.defaultProvider || now.settings.defaultModel !== settings.defaultModel)
      throw new SetupStopped("The server, key or model changed during setup. Nothing was saved. Run pion setup again.");
    save({ agentDir, fresh, endpoint, model: model.id, enabledModels, key: key === savedKey ? undefined : key });
  });
  io.say("", `Saved. Pion now starts with ${shown(`${endpoint.id}/${model.id}`)}.`, `Settings: ${agentDir}`);
  if (!settings.images?.blockImages && acceptsImages(model, endpoint)) {
    io.say('Images you attach or Pion reads can go to this model. Set "vision": "off" for this server in models.json to disable it.');
  }
  // A server may report the most a model supports, not what memory can hold.
  if (picked?.server.id === "omlx" && !endpoint.contextWindow && (model.contextWindow ?? 0) > 262_144) {
    io.say(`oMLX offers a context window of ${model.contextWindow?.toLocaleString("en-US")} tokens for it. If memory runs out in long chats,`,
      "set a lower one for this model in oMLX. Pion follows it.");
  }
  if (localOmlx && machine.emulatesBf16 && MODELS.some(known => known.bf16 && isModel(known, model.id))) {
    io.say("Tip: this model runs faster on an M1 or M2 with one oMLX setting. In its web dashboard, open Models > Manager,",
      "click the model's settings icon and turn on Advanced Settings > Float16 Activations, if it isn't on yet.");
  }
  io.say("Start Pion in a project folder with: pion");
}

/** Whether these are still the settings of a new install that nobody has used.
 * Someone can use the first server for months without changing a file, so a
 * saved chat counts as use.
 * @param {string} agentDir @param {string} templates @param {{ machine: Machine, servers: Server[] }} options @param {import("./endpoints.mjs").Endpoint[]} existing */
function untouched(agentDir, templates, options, existing) {
  let chats = false;
  try { chats = readdirSync(join(agentDir, "sessions"), { recursive: true }).some(name => String(name).endsWith(".jsonl")); }
  catch (error) { chats = /** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT"; }
  if (chats) return false;
  const first = mkdtempSync(join(tmpdir(), "pion-setup-"));
  try {
    seedConfig(first, templates, options);
    const same = (/** @type {string} */ name, /** @type {string[]} */ keys) => {
      const [now, then] = [agentDir, first].map(dir => setupFile(join(dir, name)));
      return keys.every(key => isDeepStrictEqual(now[key], then[key]));
    };
    return isDeepStrictEqual(existing, loadEndpoints(first)) &&
      same("settings.json", ["defaultProvider", "defaultModel", "enabledModels", "sessionDir"]) && same("auth.json", existing.map(({ id }) => id));
  } finally { rmSync(first, { recursive: true, force: true }); }
}

/** @param {{ agentDir: string, fresh: boolean, endpoint: import("./endpoints.mjs").Endpoint, model: string, enabledModels: string[], key?: string }} choice */
function save({ agentDir, fresh, endpoint: { id, baseUrl }, model, enabledModels, key }) {
  if (!saveEndpoint(agentDir, id, baseUrl, fresh)) {
    throw new SetupStopped(`Could not change ${join(agentDir, "models.json")}. Add this under "providers", then run pion setup again:\n  ${JSON.stringify(id)}: { "baseUrl": ${JSON.stringify(baseUrl)} }`);
  }
  const auth = join(agentDir, "auth.json");
  if (existsSync(auth)) chmodSync(auth, 0o600); // before a key goes in
  if (!updateJson(auth, keys => {
    if (key !== undefined) keys[id] = { type: "api_key", key: literalKey(key) };
    // pi wants a key that is not empty, also for a server that ignores it.
    else if (!keys[id] && !process.env[providerKeyEnv(id)]) keys[id] = { type: "api_key", key: "unused" };
  })) throw new SetupStopped("Could not save auth.json. Check the file and run pion setup again.");
  if (!updateJson(join(agentDir, "settings.json"), settings => {
    settings.defaultProvider = id;
    settings.defaultModel = model;
    settings.enabledModels = enabledModels;
  })) throw new SetupStopped("Could not save settings.json. Check the file and run pion setup again.");
}
