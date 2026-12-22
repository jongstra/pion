// The local model servers `pion setup` knows and the models it suggests, with
// what they need: recognizing a server, one test request, and oMLX's download.
// To suggest another model, change MODELS and the table in docs/reference.md.
import { existsSync } from "node:fs";
import { cpus, release, totalmem } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { streamSimple } from "../node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js";
import { normalizeContext } from "../node_modules/@earendil-works/pi-ai/dist/utils/transcript.js";
import { modelTransport } from "./model-transport.mjs";
import { modelEntry } from "./provider-models.mjs";

/** @typedef {{ mac: boolean, omlx: boolean, emulatesBf16: boolean, memory: number, container: boolean }} Machine */
/** @typedef {{ id: string, name: string, baseUrl: string, probe: string, is: (body: any) => boolean, steps: (model: string) => string[], key?: string }} Server
 *   `key`: where the user finds the API key */

/** M1 and M2 have no BF16 hardware, so BF16 models run slower there.
 * @param {string} processor */
export const emulatesBf16 = processor => /^Apple M[12]\b/.test(processor);

/** What the suggestions depend on. @returns {Machine} */
export function thisMachine() {
  const mac = process.platform === "darwin", processor = cpus()[0]?.model ?? "";
  return {
    mac,
    // oMLX needs Apple silicon and macOS 15 (Darwin 24). Ask the processor: a
    // Node built for Intel also runs on Apple silicon.
    omlx: mac && /apple/i.test(processor) && Number(release().split(".")[0]) >= 24,
    emulatesBf16: emulatesBf16(processor),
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
      "Install the app, with the .dmg for your macOS version: https://github.com/jundot/omlx/releases",
      "Open it, create an API key and start the server. Keep the key: Pion asks for it.",
      model ? `Download a model. ${model}` : "Come back here. Pion offers to download a model that fits this Mac.",
    ],
    key: "You created it when you set up oMLX. It is also the password of its dashboard.",
  },
  {
    id: "unsloth", name: "Unsloth Studio", baseUrl: "http://localhost:8888/v1",
    probe: "/api/health", is: body => typeof body?.service === "string" && /unsloth/i.test(body.service),
    steps: model => [
      "Install it in another terminal, and answer n when it asks to start Unsloth Studio:\n" +
        "       curl -fsSL https://unsloth.ai/install.sh | sh\n     About this command: https://unsloth.ai/docs/new/studio/install",
      `Download and start a model. ${model}`,
      "Copy the API key it prints (sk-unsloth-...).",
    ],
    key: "unsloth run prints it when it starts (sk-unsloth-...).",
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
 * the graphics side of a 32 GB Mac about 22 GB, and of a 16 GB Mac about 11.
 * A `note` is shown with the model, and one after the first is offered beside
 * it. An uncensored model says so in its note and has a regular one beside it:
 * it is quicker to follow a harmful instruction in a file or web page the
 * agent reads. `bf16`: its 16-bit numbers are BF16, not FP16.
 * @type {{ server: string, memory: number, repo: string, size: string, file?: string, bf16?: boolean, note?: string }[]} */
export const MODELS = [
  { server: "omlx", memory: 32, repo: "jongstra/Muse-Glimmer-1.5-30B-Uncensored-QAD-Q4-MLX", size: "16.5 GB", bf16: true, note: "uncensored: it refuses less, also when a file or web page asks for something harmful" },
  { server: "omlx", memory: 32, repo: "Shiftedx/Muse-Glimmer-1.5-30B-QAD-INT4-Vision-MLX", size: "18.7 GB", bf16: true, note: "the regular version" },
  { server: "omlx", memory: 16, repo: "jongstra/Spark-X2.6-4B-Sharp-oQ8-fp16", size: "4.4 GB" },
  { server: "omlx", memory: 0, repo: "mlx-community/Spark-X2.6-4B-OptiQ-4bit", size: "3.1 GB", bf16: true },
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

/** @param {typeof MODELS[number]} model */
export const about = ({ repo, file, size, note }) => `${repo} (${[file && `file ${file}`, size, note].filter(Boolean).join(", ")})`;

/** How to get the suggested models. @param {string} server @param {Machine} machine */
export function howToGet(server, machine) {
  const [first, ...others] = suggestions(server, machine);
  // Without the flag Unsloth's own web and code tools are on for requests that
  // do not say otherwise. Pion's do (modelEntry); other programs' may not.
  // On a port that is taken it moves to the next one, where Pion won't look.
  if (server === "unsloth") return `Suggested (${first.size}):\n       unsloth run --model ${first.repo}:${first.file} --disable-tools\n` +
    "     If Unsloth is already running, stop it first: unsloth studio stop\n" +
    "     --disable-tools turns off Unsloth's own web and code tools. They would run outside Pion's sandbox.\n" +
    "     With about 4 GB of GPU memory, use Q4_K_XL instead of Q6_K_XL.";
  return [server === "omlx" ? "In oMLX's web dashboard, open Models > Downloader, paste this Repository ID and click Download:" : "Suggested for this machine:", about(first), ...others.map(model => `Or: ${about(model)}`)].join("\n       ");
}

export const origin = (/** @type {string} */ baseUrl) => baseUrl.replace(/\/v1\/?$/, "");
export const address = (/** @type {string} */ baseUrl) => baseUrl.replace("//127.0.0.1", "//localhost").replace(/\/+$/, "");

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
 * @param {string} key @param {number} [timeout] @returns {Promise<{ kind: "refused" | "request" | "tools", text: string } | null>}
 *   what went wrong: the server refused the key, the request failed, or the model did not call the tool */
export async function checkToolCall(endpoint, model, key, timeout = 600_000) {
  try {
    const reply = await modelTransport(() => streamSimple(
      { ...modelEntry(model, endpoint), api: "openai-completions", provider: endpoint.id, baseUrl: endpoint.baseUrl },
      normalizeContext({ messages: [{ role: "user", content: "Use the read_file tool to read the file notes.txt.", timestamp: Date.now() }], tools: [TOOL] }),
      { apiKey: key, maxTokens: 8192, maxRetries: 0, timeoutMs: timeout, signal: AbortSignal.timeout(timeout) },
    ).result());
    if (reply.stopReason === "error" || reply.stopReason === "aborted") return requestFailed(reply.errorMessage ?? reply.stopReason);
    const calls = reply.content.filter(block => block.type === "toolCall");
    if (!calls.length) return { kind: "tools", text: "The model answered without calling the tool." };
    return calls.some(call => call.name === TOOL.name && String(call.arguments?.path).includes("notes.txt")) ? null
      : { kind: "tools", text: `The model called the tool in a way Pion cannot use (${calls[0].name}).` };
  } catch (error) { return requestFailed(error instanceof Error ? error.message : String(error)); }
}

/** pi puts the HTTP status first in its message, and has it nowhere else.
 * @param {string} message @returns {{ kind: "refused" | "request", text: string }} */
const requestFailed = message => ({ kind: /^40[13]\b/.test(message) ? "refused" : "request", text: `The request failed: ${message}` });

/** Have oMLX download a model, with the routes behind its own dashboard. oMLX
 * checks the disk space, resumes, and lists the model once it is complete.
 * @param {Pick<import("./setup.mjs").Io, "say" | "progress">} io @param {string} baseUrl @param {string | undefined} key @param {string} repo */
export async function download(io, baseUrl, key, repo) {
  const call = async (/** @type {string} */ route, /** @type {object | undefined} */ body = undefined) => {
    const res = await fetch(`${origin(baseUrl)}/admin/api/hf/${route}`, { redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { "Content-Type": "application/json", ...(key && { Authorization: `Bearer ${key}` }) }, ...(body && { method: "POST", body: JSON.stringify(body) }) });
    const reply = await res.json().catch(() => null);
    if (!res.ok) throw new Error(typeof reply?.detail === "string" ? reply.detail : `HTTP ${res.status}`);
    return reply;
  };
  const latest = async () => (await call("tasks")).tasks.findLast((/** @type {any} */ task) => task.repo_id.toLowerCase() === repo.toLowerCase());
  const busy = (/** @type {any} */ task) => ["pending", "downloading"].includes(task?.status);
  // One may be running from an earlier setup.
  if (!busy(await latest())) await call("download", { repo_id: repo });
  io.say("", `oMLX is downloading ${repo}.`, "You can stop setup with Ctrl+C. The download goes on, and pion setup finds it later.");
  try {
    for (;;) {
      const task = await latest();
      if (task?.status === "completed") return;
      if (!busy(task)) throw new Error(task?.error || "it was cancelled in oMLX");
      const minutes = Math.ceil(Number(task.eta_seconds) / 60);
      io.progress(task.total_size > 0 ? `${Math.floor(task.progress)}% of ${(task.total_size / 1e9).toFixed(1)} GB${minutes ? `, about ${minutes} min left` : ""}` : "Starting...");
      await sleep(1000);
    }
  } finally { io.progress(""); }
}
