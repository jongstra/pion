import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const nonEmpty = (/** @type {unknown} */ v) =>
  typeof v === "string" && v.trim() !== "" ? v : undefined;

/**
 * Read the optional `pion` override block from <agentDir>/settings.json.
 * Unknown keys survive pi's own settings writes, so this is a safe home for
 * the endpoint URL (which auth.json has no field for).
 * @param {string} agentDir
 * @returns {{llmBaseUrl?: string}}
 */
export function loadPionSettings(agentDir) {
  const p = join(agentDir, "settings.json");
  if (!existsSync(p)) return {};
  try {
    const s = JSON.parse(readFileSync(p, "utf8"));
    return s && typeof s.pion === "object" && s.pion ? s.pion : {};
  } catch {
    return {};
  }
}

/**
 * Endpoint URL precedence (first non-empty wins):
 * env var → settings.json `pion.llmBaseUrl` → org-config.json default.
 * @param {{llmBaseUrl: string, llmBaseUrlEnvOverride: string}} org
 * @param {Record<string, string|undefined>} env
 * @param {{llmBaseUrl?: string}} pionSettings
 * @returns {string}
 */
export function resolveBaseUrl(org, env, pionSettings) {
  return nonEmpty(env[org.llmBaseUrlEnvOverride]) ?? nonEmpty(pionSettings.llmBaseUrl) ?? org.llmBaseUrl;
}
