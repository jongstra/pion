import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { trimmedOutput } from "../lib/read-guard.mjs";
import { subagentHistory } from "../lib/subagent.mjs";

export default function (pi: ExtensionAPI) {
  pi.on("tool_result", async (event, ctx) => {
    // Workers budget their own results after the sandbox has seen the full diagnostics.
    if (event.isError || subagentHistory.getStore()) return;
    if (!["read", "grep", "bash", "web_fetch", "web_search", "subagent"].includes(event.toolName)) return;
    const content = trimmedOutput(event.content, ctx.getContextUsage(), ctx.ui);
    if (content) return { content };
  });
}
