/**
 * Helpers for parsing model lists returned by OpenAI-compatible /models endpoints.
 * @module provider-models
 */
import { shown } from "./display.mjs";

/**
 * @typedef {{id: string, contextWindow?: number}} DiscoveredModel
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
 * extracting optional context-length metadata when the server provides it.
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
      return contextWindow ? { id: m.id, contextWindow } : { id: m.id };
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
 * Fill missing contextWindow values in `models` from `extra` entries with the
 * same id. Values already present in `models` win.
 * @param {DiscoveredModel[]} models
 * @param {DiscoveredModel[]} extra
 * @returns {DiscoveredModel[]}
 */
export function mergeContextWindows(models, extra) {
  const byId = new Map(extra.filter((m) => m.contextWindow).map((m) => [m.id, m.contextWindow]));
  return models.map((m) =>
    m.contextWindow || !byId.has(m.id) ? m : { ...m, contextWindow: byId.get(m.id) },
  );
}
