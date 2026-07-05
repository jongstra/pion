import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadOrgConfig } from "../lib/profiles.mjs";
import { parseModelList } from "../lib/provider-models.mjs";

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
  const baseUrl = process.env[org.llmBaseUrlEnvOverride] ?? org.llmBaseUrl;

  // Model discovery from the endpoint (async factory completes before startup);
  // model-agnostic per handoff D3. Falls back to a static placeholder entry.
  let models = [modelEntry(org.fallbackModelId)];
  try {
    const headers: Record<string, string> = {};
    const key = process.env[org.llmApiKeyEnv];
    if (key) headers.Authorization = `Bearer ${key}`;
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
    apiKey: `$${org.llmApiKeyEnv}`,
    api: "openai-completions",
    models,
  });
}
