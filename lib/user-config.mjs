import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Per-user Pion overrides, read from <agentDir>/pion.json (i.e.
 * ~/.pion/agent/pion.json under the launcher). Optional file; absent or
 * corrupt → {}.
 * @typedef {{llmBaseUrl?: string, llmApiKey?: string}} UserConfig
 * @param {string} agentDir
 * @returns {UserConfig}
 */
export function loadUserConfig(agentDir) {
  const p = join(agentDir, "pion.json");
  if (!existsSync(p)) return {};
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return {};
  }
}

/**
 * Resolve the provider endpoint + key, precedence highest first:
 * env var → user pion.json → org-config.json placeholder.
 * @param {{llmBaseUrl: string, llmBaseUrlEnvOverride: string, llmApiKeyEnv: string}} org
 * @param {Record<string, string|undefined>} env
 * @param {UserConfig} userCfg
 * @returns {{baseUrl: string, discoveryKey: string|undefined, apiKeyRef: string}}
 */
export function resolveProviderConfig(org, env, userCfg) {
  const envKey = env[org.llmApiKeyEnv];
  return {
    baseUrl: env[org.llmBaseUrlEnvOverride] ?? userCfg.llmBaseUrl ?? org.llmBaseUrl,
    // Concrete key value used for the model-discovery request header (if any).
    discoveryKey: envKey ?? userCfg.llmApiKey,
    // Reference handed to pi.registerProvider. Env wins (dev override); else a
    // literal/`!command` from pion.json; else the env-var reference so pi's
    // auth.json or the env var still resolve it at request time.
    apiKeyRef: envKey ? `$${org.llmApiKeyEnv}` : (userCfg.llmApiKey ?? `$${org.llmApiKeyEnv}`),
  };
}
