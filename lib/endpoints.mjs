import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { writeText } from "./settings.mjs";

/** A model whose server reports no context window gets this one. It has to
 * leave pi room to work, not just to load: pi clamps every request into the
 * room the conversation leaves and keeps a reserve for compaction, so at 8,192
 * a stub server saw max_completion_tokens fall 3,231 -> 89 -> 1 while pi
 * compacted on every turn, with no error shown anywhere. 32,768 clears the two
 * numbers pi sizes a request against (CONTEXT_SAFETY_TOKENS, 4,096, and its
 * 16,384-token compaction reserve, which apply at different moments rather
 * than stacking) and is a common native window for a local model.
 * Guessing too high is the better failure: an endpoint that really serves less
 * refuses the request in words pi recognizes, and pi compacts once and retries,
 * where guessing too low is silent. Discovery wins whenever it finds a length
 * (lib/provider-models.mjs), and models.json overrides both. */
export const DEFAULT_CONTEXT_WINDOW = 32768;
/** Per reply, including reasoning. Long reasoning traces can use 65,536
 * tokens before the model writes any code. pi reduces each request to fit
 * the remaining context. Providers can set a lower output cap in models.json. */
export const DEFAULT_MAX_TOKENS = 250_000;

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
 * @typedef {{id: string, baseUrl: string, contextWindow?: number, maxTokens?: number, maxSubagents?: number}} Endpoint
 */

// How many read-only workers ask one server at the same time. Each needs its
// own context in the server's memory, so more is the user's choice.
export const DEFAULT_SUBAGENTS = 3, MAX_SUBAGENTS = 16;

/** @param {unknown} v @returns {v is number} */
const isPosNum = (v) => typeof v === "number" && Number.isFinite(v) && v > 0;

/**
 * Read the LLM endpoints Pion should serve, from <agentDir>/models.json.
 * Each provider needs only a `baseUrl`; Pion discovers its models. Optional
 * `contextWindow`/`maxTokens` per provider override discovery, and
 * `maxSubagents` sets how many read-only workers run at once. Returns one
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
        const p = /** @type {{baseUrl: string, contextWindow?: unknown, maxTokens?: unknown, maxSubagents?: unknown}} */ (v);
        return {
          id,
          // Trailing slashes off: discovery appends "/models" and a double
          // slash 404s on some servers.
          baseUrl: p.baseUrl.trim().replace(/\/+$/, ""),
          ...(isPosNum(p.contextWindow) ? { contextWindow: p.contextWindow } : {}),
          ...(isPosNum(p.maxTokens) ? { maxTokens: p.maxTokens } : {}),
          ...(isPosNum(p.maxSubagents) && Number.isInteger(p.maxSubagents) && p.maxSubagents <= MAX_SUBAGENTS
            ? { maxSubagents: p.maxSubagents } : {}),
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
 * Save `maxSubagents` for one provider in <agentDir>/models.json. The user edits
 * that file by hand, so keep its comments and layout: change the one value in the
 * text, and only write a text that parses to exactly the intended settings.
 * @param {string} agentDir @param {string} id @param {number} count
 * @returns {boolean} false when the file is left as it was
 */
export function saveMaxSubagents(agentDir, id, count) {
  try {
    const path = realpathSync(join(agentDir, "models.json")), text = readFileSync(path, "utf8");
    const parse = (/** @type {string} */ json) => JSON.parse(stripLineComments(json));
    const intended = parse(text);
    if (!intended.providers[id].baseUrl) return false;
    intended.providers[id].maxSubagents = count;
    if (isDeepStrictEqual(parse(text), intended)) return true;
    const edits = [
      ...[...text.matchAll(/("maxSubagents"\s*:\s*)("[^"]*"|[^\s,}]+)/g)].map((m) => ({ from: m.index + m[1].length, to: m.index + m[0].length, text: `${count}` })),
      ...[...text.matchAll(/"((?:[^"\\]|\\.)*)"\s*:\s*\{/g)].map((m) => ({ from: m.index + m[0].length, to: m.index + m[0].length, text: ` "maxSubagents": ${count},` })),
    ];
    for (const edit of edits) {
      const next = text.slice(0, edit.from) + edit.text + text.slice(edit.to);
      try {
        if (!isDeepStrictEqual(parse(next), intended)) continue;
      } catch { continue; }
      writeText(path, next);
      return true;
    }
  } catch {}
  return false;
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
