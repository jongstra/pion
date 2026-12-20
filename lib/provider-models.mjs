/**
 * Helpers for parsing model lists returned by OpenAI-compatible /models endpoints.
 * @module provider-models
 */
import { shown } from "./display.mjs";

/**
 * @typedef {{id: string, contextWindow?: number, maxTokens?: number, nonChat?: boolean}} DiscoveredModel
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
