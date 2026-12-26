// One test request to a model, for `pion setup`: does it call a tool?
import { streamSimple } from "../node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js";
import { normalizeContext } from "../node_modules/@earendil-works/pi-ai/dist/utils/transcript.js";
import { modelTransport } from "./model-transport.mjs";
import { modelEntry } from "./provider-models.mjs";

const TOOL = { name: "read_file", description: "Read a text file.",
  parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false } };

/** Ask the model for one tool call, with the request Pion itself would send.
 * The tool does not exist: nothing is read.
 * @param {import("./endpoints.mjs").Endpoint} endpoint @param {import("./provider-models.mjs").DiscoveredModel} model
 * @param {string} key @param {number} [timeout] @returns {Promise<{ kind: "refused" | "request" | "tools", text: string } | null>}
 *   what went wrong: the server refused the key, the request failed, or the model did not call the tool */
export async function checkToolCall(endpoint, model, key, timeout = 600_000) {
  try {
    const entry = modelEntry(model, endpoint);
    const reply = await modelTransport(() => streamSimple(
      { ...entry, api: "openai-completions", provider: endpoint.id, baseUrl: endpoint.baseUrl },
      normalizeContext({ messages: [{ role: "user", content: "Use the read_file tool to read the file notes.txt.", timestamp: Date.now() }], tools: [TOOL] }),
      { apiKey: key, maxTokens: Math.min(entry.maxTokens, 8192), maxRetries: 0, timeoutMs: timeout, signal: AbortSignal.timeout(timeout) },
    ).result());
    if (reply.stopReason === "error" || reply.stopReason === "aborted") return requestFailed(reply.errorMessage ?? reply.stopReason);
    const calls = reply.content.filter(block => block.type === "toolCall");
    if (!calls.length) return { kind: "tools", text: "The model answered without calling the tool." };
    if (calls.some(({ name, arguments: args, argumentsError }) => name === TOOL.name && !argumentsError &&
      (args?.path === "notes.txt" || args?.path === "./notes.txt") && Object.keys(args).length === 1)) return null;
    return { kind: "tools", text: `The model called the tool in a way Pion cannot use (${calls[0].name}).` };
  } catch (error) { return requestFailed(error instanceof Error ? error.message : String(error)); }
}

/** pi puts the HTTP status first in its message, and has it nowhere else.
 * @param {string} message @returns {{ kind: "refused" | "request", text: string }} */
const requestFailed = message => ({ kind: /^40[13]\b/.test(message) ? "refused" : "request", text: `The request failed: ${message}` });
