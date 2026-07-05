import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { loadOrgConfig } from "../lib/profiles.mjs";
import { parseModelList } from "../lib/provider-models.mjs";
import { loadUserConfig, resolveProviderConfig } from "../lib/user-config.mjs";

function modelEntry(id: string) {
  return {
    id,
    name: id,
    reasoning: false,
    input: ["text"] as ("text" | "image")[],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 8192,
  };
}

export default async function (pi: ExtensionAPI) {
  const org = loadOrgConfig();
  // Endpoint + key resolve from (highest first): env var → ~/.pion/agent/pion.json
  // → org-config.json placeholder. The key also honors pi's auth.json at
  // request time (see README).
  const userCfg = loadUserConfig(getAgentDir());
  const { baseUrl, discoveryKey, apiKeyRef } = resolveProviderConfig(org, process.env, userCfg);

  // Model discovery from the endpoint (async factory completes before startup);
  // model-agnostic per handoff D3. Falls back to a static placeholder entry.
  let models = [modelEntry(org.fallbackModelId)];
  try {
    const headers: Record<string, string> = {};
    // Only a concrete key can be a Bearer header; `$env`/`!command` refs are
    // resolved by pi at request time, not here.
    if (discoveryKey && !discoveryKey.startsWith("!") && !discoveryKey.startsWith("$")) {
      headers.Authorization = `Bearer ${discoveryKey}`;
    }
    const res = await fetch(`${baseUrl}/models`, { headers, signal: AbortSignal.timeout(3000) });
    if (res.ok) {
      const ids = parseModelList(await res.json());
      if (ids.length > 0) models = ids.map(modelEntry);
    }
  } catch {
    // endpoint unreachable at startup — static fallback keeps pi usable offline
  }

  pi.registerProvider(org.providerId, {
    name: org.productName,
    baseUrl,
    apiKey: apiKeyRef,
    api: "openai-completions",
    models,
  });
}
