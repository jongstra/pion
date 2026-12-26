/**
 * Helpers for parsing model lists returned by OpenAI-compatible /models endpoints.
 * @module provider-models
 */
import { join } from "node:path";
import { readStoredCredential } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/auth-storage.js";
import { resolveConfigValue } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/resolve-config-value.js";
import { shown } from "./display.mjs";
import { DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS } from "./endpoints.mjs";

/**
 * @typedef {{id: string, contextWindow?: number, maxTokens?: number, nonChat?: boolean, unsloth?: boolean}} DiscoveredModel
 */

/** Pi's agent can supply a placeholder when no model is available.
 * @param {import("@earendil-works/pi-coding-agent").ExtensionContext["model"]} model */
export function selectedModel(model) {
  return model?.api === "unknown" && model.provider === "unknown" && model.id === "unknown" ? undefined : model;
}

/** @param {{defaultProvider?:unknown, defaultModel?:unknown} | null} settings */
export function configuredModel(settings) {
  const { defaultProvider: provider, defaultModel: id } = settings ?? {};
  return typeof provider === "string" && provider && typeof id === "string" && id ? { provider, id } : null;
}

/** @param {{provider:string, id:string} | null | undefined} model */
export const modelName = model => model ? shown(`${model.provider}/${model.id}`) : null;

/**
 * Pick a usable context length from the non-standard fields various servers
 * attach to model entries. Order matters: `loaded_context_length` (LM Studio)
 * is what the model is actually serving right now, so it beats the declared
 * maximums (`context_length` OpenRouter/Together, `context_window` Groq,
 * `max_model_len` vLLM, `max_context_length` LM Studio/Mistral).
 * @param {any} m
 * @returns {number|undefined}
 */
function contextLengthOf(m) {
  for (const v of [m?.loaded_context_length, m?.context_length, m?.context_window, m?.max_model_len, m?.max_context_length]) {
    if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
  }
  return undefined;
}

/**
 * Parse an OpenAI-style `/v1/models` response body into model entries,
 * extracting optional context and output limits.
 * Returns an empty array for any malformed or missing input.
 *
 * @param {unknown} body - Parsed JSON response body.
 * @returns {DiscoveredModel[]}
 */
export function parseModelList(body) {
  const raw = /** @type {any} */ (body);
  const data = Array.isArray(raw?.data) ? /** @type {any[]} */ (raw.data) : [];
  return data
    .filter((/** @type {any} */ m) => typeof m?.id === "string" && m.id.length > 0)
    .map((/** @type {any} */ m) => {
      const contextWindow = contextLengthOf(m);
      // Only explicit output fields. A generic max_tokens may be the context size.
      const limits = [m.max_completion_tokens, m.max_output_tokens, m.top_provider?.max_completion_tokens]
        .filter(n => Number.isSafeInteger(n) && n > 0);
      return {
        id: m.id,
        ...(typeof m.type === "string" && /^(?:embeddings?|rerank(?:er)?)$/i.test(m.type) && { nonChat: true }),
        ...(typeof m.owned_by === "string" && /^unsloth/i.test(m.owned_by) && { unsloth: true }),
        ...(contextWindow && { contextWindow }),
        ...(limits.length && { maxTokens: Math.min(...limits) }),
      };
    });
}

/**
 * LM Studio's native REST endpoint (…/api/v0/models) reports real context
 * lengths that its OpenAI-compat /v1/models omits. Derive it from a /v1
 * baseUrl; null when the baseUrl doesn't follow that shape.
 * @param {string} baseUrl
 * @returns {string|null}
 */
export function nativeModelsUrl(baseUrl) {
  const m = baseUrl.match(/^(.*)\/v1\/?$/);
  return m ? `${m[1]}/api/v0/models` : null;
}

/**
 * The primary endpoint decides which models exist and supplies the context
 * window when known. Respect the lower output limit if both report one.
 * @param {DiscoveredModel[]} models
 * @param {DiscoveredModel[]} extra
 * @returns {DiscoveredModel[]}
 */
export function mergeModelLimits(models, extra) {
  const byId = new Map(extra.map(m => [m.id, m]));
  // Either listing can identify a non-chat model. Unknown types stay usable.
  const excluded = new Set([...models, ...extra].filter(m => m.nonChat).map(m => m.id));
  return models.filter(model => !excluded.has(model.id)).map(model => {
    const native = byId.get(model.id);
    if (!native) return model;
    const merged = { ...native, ...model };
    if (native.maxTokens && model.maxTokens) merged.maxTokens = Math.min(native.maxTokens, model.maxTokens);
    return merged;
  });
}

/**
 * The model as Pion registers it with pi. Explicit settings win. A server may
 * lower the default reply budget for an individual model, even if its context
 * window is much larger.
 *
 * Unsloth Studio has web, Python and terminal tools of its own, and runs them
 * on its host: outside Pion's sandbox, without Pion's permission questions.
 * `unsloth run` turns them on for a request that brings no tools, such as the
 * summary of a long chat. pi adds these fields to the body of every request,
 * so none leaves it to the server. Other servers may refuse a field they do
 * not know, so only Unsloth gets it.
 * @param {DiscoveredModel} model
 * @param {import("./endpoints.mjs").Endpoint} endpoint
 */
export function modelEntry(model, endpoint) {
  return {
    id: model.id,
    name: model.id,
    reasoning: false,
    input: /** @type {("text" | "image")[]} */ (["text"]),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: endpoint.contextWindow ?? model.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
    maxTokens: endpoint.maxTokens ?? Math.min(DEFAULT_MAX_TOKENS, model.maxTokens ?? Infinity),
    ...((model.unsloth || /unsloth/i.test(endpoint.id)) && { samplingParams: { enable_tools: false } }),
  };
}

/**
 * The API key stored for a provider in <agentDir>/auth.json, if it is a plain
 * key. Other credentials (OAuth) are not something Pion's endpoints use, so
 * they read as "no key" rather than being put into an Authorization header.
 * @param {string} agentDir @param {string} id @returns {string | undefined}
 */
export function storedApiKey(agentDir, id) {
  try {
    const entry = readStoredCredential(id, join(agentDir, "auth.json"));
    return entry?.type === "api_key" && entry.key ? resolveConfigValue(entry.key) : undefined;
  } catch { return undefined; } // unreadable: discover without a key
}

/** Whether a request can carry this key. One copied with a "…" or a curly
 * quote in it cannot. @param {string} key */
export function canSend(key) {
  try { return Boolean(new Headers({ Authorization: `Bearer ${key}` })); } catch { return false; }
}

/** `status` is for people. `code` is for code: the server refused the key, the
 * key cannot be sent at all, or the server works but has no model to chat with.
 * @typedef {{ models: DiscoveredModel[], status: string, action?: string, code?: "refused" | "bad-key" | "empty" }} Discovery */

/**
 * Keep failures distinct without exposing response bodies, keys or raw URLs.
 * An unavailable endpoint registers empty without blocking other providers.
 * @param {string} url @param {string | undefined} key @param {AbortSignal} signal @returns {Promise<Discovery>}
 */
async function fetchModels(url, key, signal) {
  // Without this it would look like a server that is down.
  if (key && !canSend(key)) return {
    models: [], code: "bad-key", status: "API key contains an invalid character",
    action: "Copy this provider’s API key again into auth.json or its API-key environment variable, then restart Pion.",
  };
  try {
    /** @type {Record<string, string>} */
    const headers = {};
    if (key) headers.Authorization = `Bearer ${key}`;
    const res = await fetch(url, { headers, redirect: "error", signal });
    if (res.status === 401 || res.status === 403) return {
      models: [], code: "refused", status: `authentication rejected (HTTP ${res.status})`,
      action: "Check this provider’s credentials in auth.json or its API-key environment variable, then restart Pion.",
    };
    if (!res.ok) return {
      models: [], status: `discovery failed (HTTP ${res.status})`,
      action: "Check the endpoint URL in models.json and the server’s /models route, then restart Pion.",
    };
    const body = await res.json();
    const models = parseModelList(body);
    if (!Array.isArray(body?.data) || body.data.length > 0 && !models.length) throw new SyntaxError("Invalid model list");
    return models.length ? { models, status: "available" } : {
      models, code: "empty", status: "no models returned", action: "Load or enable a model on this server, then restart Pion.",
    };
  } catch (error) {
    if (error instanceof SyntaxError) return {
      models: [], status: "invalid model list", action: "Check that this endpoint serves an OpenAI-compatible /models response, then restart Pion.",
    };
    return {
      models: [], status: error instanceof Error && error.name === "TimeoutError" ? "discovery timed out" : "endpoint unreachable",
      action: "Check that the server is running, the URL in models.json is correct, and any required VPN is connected; then restart Pion.",
    };
  }
}

/**
 * Model discovery for one endpoint: the OpenAI-compat /models list, enriched
 * with real context lengths from LM Studio's native /api/v0/models when the
 * server exposes it (/v1/models omits them; other servers 404 harmlessly).
 * @param {string} baseUrl @param {string} [key] @returns {Promise<Discovery>}
 */
export async function discoverModels(baseUrl, key) {
  const nativeUrl = nativeModelsUrl(baseUrl);
  const timeout = AbortSignal.timeout(3000), cancel = new AbortController();
  const primary = fetchModels(`${baseUrl}/models`, key, timeout);
  const metadata = nativeUrl ? fetchModels(nativeUrl, key, AbortSignal.any([timeout, cancel.signal])) : null;
  const v1 = await primary;
  // Both requests start together, but only the primary list can supply models.
  if (!v1.models.length) {
    cancel.abort();
    return v1;
  }
  const models = mergeModelLimits(v1.models, (await metadata)?.models ?? []);
  if (!models.length) return {
    models, code: "empty", status: "no chat models returned", action: "Load a chat model on this server, then restart Pion.",
  };
  return { ...v1, models };
}
