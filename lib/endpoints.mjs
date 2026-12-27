import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { withProfileLock } from "./profile-lock.mjs";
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
 * @typedef {"auto" | "off" | string[]} Vision
 * @typedef {{id: string, baseUrl: string, contextWindow?: number, maxTokens?: number, vision?: Vision,
 *   maxSubagents?: number, discoveryTimeoutMs?: number, lmStudioMetadata?: boolean}} Endpoint
 */

export const DISCOVERY_TIMEOUT_MS = 3000;

// How many read-only workers ask one server at the same time. Each needs its
// own context in the server's memory, so more is the user's choice.
export const DEFAULT_SUBAGENTS = 3, MAX_SUBAGENTS = 16;

/** One URL check for setup, offline diagnostics and request authorization.
 * @param {string} value */
export function endpointUrl(value) {
  try {
    const url = new URL(value);
    // A trailing ? or # also swallows an appended /models, even though
    // URL.search and URL.hash both return an empty string in that case.
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || /[?#]/.test(url.href)) return null;
    return url;
  } catch { return null; }
}

/** @param {unknown} patterns @returns {patterns is string[]} */
export function validModelPatterns(patterns) {
  return Array.isArray(patterns) && patterns.length > 0 && patterns.every(p => typeof p === "string" && p.trim() !== "");
}

/** @param {unknown} v @returns {v is number} */
const isPosNum = (v) => typeof v === "number" && Number.isFinite(v) && v > 0;

/** Unrecognized settings must never enable image input.
 * @param {unknown} value @returns {Vision} */
const visionSetting = value => value === "auto" || validModelPatterns(value) ? value : "off";

/**
 * Read the LLM endpoints Pion should serve, from <agentDir>/models.json.
 * Each provider needs only a `baseUrl`; Pion discovers its models. Optional
 * `contextWindow`/`maxTokens` per provider override discovery,
 * `discoveryTimeoutMs` can shorten the wait at startup,
 * `lmStudioMetadata: false` skips the optional metadata request.
 * `vision` can override automatic detection with "off" or exact model IDs.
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
        const p = /** @type {{baseUrl: string} & Record<string, unknown>} */ (v);
        return {
          id,
          // Trailing slashes off: discovery appends "/models" and a double
          // slash 404s on some servers.
          baseUrl: p.baseUrl.trim().replace(/\/+$/, ""),
          ...(isPosNum(p.contextWindow) ? { contextWindow: p.contextWindow } : {}),
          ...(isPosNum(p.maxTokens) ? { maxTokens: p.maxTokens } : {}),
          ...(p.lmStudioMetadata === false ? { lmStudioMetadata: false } : {}),
          ...(p.vision !== undefined ? { vision: visionSetting(p.vision) } : {}),
          ...(isPosNum(p.discoveryTimeoutMs) && Number.isInteger(p.discoveryTimeoutMs) && p.discoveryTimeoutMs <= DISCOVERY_TIMEOUT_MS
            ? { discoveryTimeoutMs: p.discoveryTimeoutMs } : {}),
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
 * Change <agentDir>/models.json. The user edits that file by hand, so keep its
 * comments and layout: `edits` offers changed texts, and only one that parses
 * to exactly the intended settings is written.
 * @param {string} agentDir
 * @param {(settings: any) => boolean | void} change makes the intended settings; false: not possible
 * @param {(text: string) => string[]} edits
 * @returns {boolean} false when the file is left as it was
 */
function editModels(agentDir, change, edits) {
  try {
    const file = join(agentDir, "models.json");
    return withProfileLock(file, () => {
      const path = realpathSync(file), text = readFileSync(path, "utf8");
      const parse = (/** @type {string} */ json) => JSON.parse(stripLineComments(json));
      const intended = parse(text);
      if (change(intended) === false) return false;
      if (isDeepStrictEqual(parse(text), intended)) return true;
      for (const next of edits(text)) {
        try {
          if (!isDeepStrictEqual(parse(next), intended)) continue;
        } catch { continue; }
        writeText(path, next);
        return true;
      }
      return false;
    });
  } catch { return false; }
}

/** `text` with something put in place of every match, one match at a time.
 * @param {string} text @param {RegExp} pattern @param {(match: RegExpExecArray) => string} change */
const each = (text, pattern, change) => [...text.matchAll(pattern)].map((m) => text.slice(0, m.index) + change(m) + text.slice(m.index + m[0].length));

/** Save `maxSubagents` for one provider.
 * @param {string} agentDir @param {string} id @param {number} count */
export function saveMaxSubagents(agentDir, id, count) {
  return editModels(agentDir, (settings) => {
    if (!settings.providers[id].baseUrl) return false;
    settings.providers[id].maxSubagents = count;
  }, (text) => [
    ...each(text, /("maxSubagents"\s*:\s*)("[^"]*"|[^\s,}]+)/g, (m) => `${m[1]}${count}`),
    ...each(text, /"((?:[^"\\]|\\.)*)"\s*:\s*\{/g, (m) => `${m[0]} "maxSubagents": ${count},`),
  ]);
}

/** Save a provider's address, for a new provider or one that has another.
 * `only`: it takes the place of the providers in the file, which are the
 * ones from Pion's template and not the user's.
 * @param {string} agentDir @param {string} id @param {string} baseUrl @param {boolean} [only] */
export function saveEndpoint(agentDir, id, baseUrl, only = false) {
  const entry = `${JSON.stringify(id)}: { "baseUrl": ${JSON.stringify(baseUrl)} }`;
  return editModels(agentDir, (settings) => {
    settings.providers = only ? { [id]: { baseUrl } } : { ...settings.providers, [id]: { ...settings.providers?.[id], baseUrl } };
  }, (text) => only ? each(text, /"[^"]+"\s*:\s*\{[^{}]*\}/g, () => entry) : [
    ...each(text, /("baseUrl"\s*:\s*)"[^"]*"/g, (m) => m[1] + JSON.stringify(baseUrl)),
    ...each(text, /"providers"\s*:\s*\{/g, (m) => `${m[0]}\n    ${entry},`),
    ...each(text, /"providers"\s*:\s*\{\s*\}/g, () => `"providers": {\n    ${entry}\n  }`),
  ]);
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
