import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { AuthStorage, getAgentDir } from "@earendil-works/pi-coding-agent";
import { loadOrgConfig } from "../lib/profiles.mjs";
import { parseModelList } from "../lib/provider-models.mjs";
import { loadPionSettings, resolveBaseUrl } from "../lib/user-config.mjs";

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
  // Endpoint URL: env var → settings.json `pion.llmBaseUrl` → org-config default.
  const baseUrl = resolveBaseUrl(org, process.env, loadPionSettings(getAgentDir()));

  // API key: env var, else pi's native auth.json (resolves literals, `$env`,
  // and `!command`). pi applies the same resolution at request time, so this
  // one key source covers both model discovery and live requests.
  let discoveryKey = process.env[org.llmApiKeyEnv];
  if (!discoveryKey) {
    try {
      discoveryKey = await AuthStorage.create().getApiKey(org.providerId);
    } catch {
      // no auth.json / unreadable — proceed keyless
    }
  }

  // Model discovery from the endpoint (async factory completes before startup);
  // model-agnostic per handoff D3. Falls back to a static placeholder entry.
  let models = [modelEntry(org.fallbackModelId)];
  try {
    const headers: Record<string, string> = {};
    if (discoveryKey) headers.Authorization = `Bearer ${discoveryKey}`;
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
    // pi resolves this at request time: auth.json[pion-org] wins, else this env ref.
    apiKey: `$${org.llmApiKeyEnv}`,
    api: "openai-completions",
    models,
  });
}
