import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Strip whole-line `//` comments (models.json allows them) without touching
 * the `://` inside URLs — only lines whose first non-space chars are `//` go.
 * @param {string} text
 * @returns {string}
 */
function stripLineComments(text) {
  return text
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("//"))
    .join("\n");
}

/**
 * @typedef {{id: string, baseUrl: string, contextWindow?: number, maxTokens?: number}} Endpoint
 */

/** @type {(v: unknown) => v is number} */
const isPosNum = (v) => typeof v === "number" && Number.isFinite(v) && v > 0;

/**
 * Read the LLM endpoints Pion should serve, from <agentDir>/models.json.
 * Each provider needs only a `baseUrl`; Pion discovers its models. Optional
 * `contextWindow`/`maxTokens` per provider override discovery. Returns one
 * entry per provider that declares a non-empty baseUrl, in file order.
 * @param {string} agentDir
 * @returns {Endpoint[]}
 */
export function loadEndpoints(agentDir) {
  const path = join(agentDir, "models.json");
  if (!existsSync(path)) return [];
  try {
    const cfg = JSON.parse(stripLineComments(readFileSync(path, "utf8")));
    const providers = cfg && typeof cfg.providers === "object" && cfg.providers ? cfg.providers : {};
    return Object.entries(providers)
      .filter(([, v]) => v && typeof v.baseUrl === "string" && v.baseUrl.trim() !== "")
      .map(([id, v]) => {
        const p = /** @type {{baseUrl: string, contextWindow?: unknown, maxTokens?: unknown}} */ (v);
        return {
          id,
          baseUrl: p.baseUrl,
          ...(isPosNum(p.contextWindow) ? { contextWindow: p.contextWindow } : {}),
          ...(isPosNum(p.maxTokens) ? { maxTokens: p.maxTokens } : {}),
        };
      });
  } catch {
    return [];
  }
}

/**
 * Env var name that can override a provider's API key, e.g.
 * "lmstudio" -> "LMSTUDIO_API_KEY", "your_org" -> "YOUR_ORG_API_KEY".
 * @param {string} id
 * @returns {string}
 */
export function providerKeyEnv(id) {
  return `${id.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`;
}
