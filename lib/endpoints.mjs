import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** A model whose server reports no context window gets this one. */
export const DEFAULT_CONTEXT_WINDOW = 8192;
/** The longest single reply: room for a long file or README in one write,
 * with thinking before it. No server reports an output limit. pi fits each
 * request into the room the conversation leaves, so a small context needs no
 * lower value here; the limit only stops one runaway reply. */
export const DEFAULT_MAX_TOKENS = 65536;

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
 * A missing file is normal (returns []); an unparseable file also returns []
 * but reports via `warn` — silently dropping every endpoint would leave pi
 * on its built-in provider catalog with no hint why.
 * @param {string} agentDir
 * @param {(msg: string) => void} [warn]
 * @returns {Endpoint[]}
 */
export function loadEndpoints(agentDir, warn = (msg) => console.error(msg)) {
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
          // Trailing slashes off: discovery appends "/models" and a double
          // slash 404s on some servers.
          baseUrl: p.baseUrl.trim().replace(/\/+$/, ""),
          ...(isPosNum(p.contextWindow) ? { contextWindow: p.contextWindow } : {}),
          ...(isPosNum(p.maxTokens) ? { maxTokens: p.maxTokens } : {}),
        };
      });
  } catch (e) {
    warn(
      `Pion: ${path} is not valid JSON (${e instanceof Error ? e.message : e}), ` +
        `so no endpoints are loaded. Note: only whole-line // comments are supported.`,
    );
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
