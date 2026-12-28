// Setup only needs pi's credential reader and config value resolution.
// Loading the full agent here would pull the editor into setup.
import { join } from "node:path";
import { readStoredCredential } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/auth-storage.js";
import { isCommandConfigValue, resolveConfigValue } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/resolve-config-value.js";

/**
 * The API key stored for a provider in <agentDir>/auth.json, if it is a plain
 * key. Other credentials (OAuth) are not something Pion's endpoints use, so
 * they read as "no key" rather than being put into an Authorization header.
 * Early discovery never executes key commands. Null defers the lookup
 * until the provider extension actually loads.
 * @param {string} agentDir @param {string} id @param {boolean} [early]
 */
export function storedApiKey(agentDir, id, early = false) {
  const entry = readStoredCredential(id, join(agentDir, "auth.json"));
  if (early && entry?.type === 'api_key' && typeof entry.key === 'string' && isCommandConfigValue(entry.key)) return null;
  return resolveApiKey(entry);
}

/** Resolve only the entry setup reviewed, including any key command.
 * @param {{ type: string, key?: string } | undefined} entry */
export function resolveApiKey(entry) {
  try { return entry?.type === "api_key" && entry.key ? resolveConfigValue(entry.key) : undefined; }
  catch { return undefined; }
}
