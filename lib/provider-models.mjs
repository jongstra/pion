/**
 * Helpers for parsing model lists returned by OpenAI-compatible /models endpoints.
 * @module provider-models
 */

/**
 * Parse an OpenAI-style `/v1/models` response body into an array of model ID strings.
 * Returns an empty array for any malformed or missing input.
 *
 * @param {unknown} body - Parsed JSON response body.
 * @returns {string[]} Array of model ID strings.
 */
export function parseModelList(body) {
  const raw = /** @type {any} */ (body);
  const data = Array.isArray(raw?.data) ? /** @type {any[]} */ (raw.data) : [];
  return data.map((/** @type {any} */ m) => m?.id).filter((/** @type {any} */ id) => typeof id === "string" && id.length > 0);
}
