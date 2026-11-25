import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  readBudget,
  budgetedExcerpt,
  estimateTokens,
  shouldTrimRead,
} from "../lib/read-guard.mjs";

// Bound text output to the remaining context budget, retaining at most
// 30 initial lines and a notice. Adapted from little-coder (MIT).
export default function (pi: ExtensionAPI) {
  pi.on("tool_result", async (event, ctx) => {
    if (!["read", "grep", "bash", "web_fetch", "web_search"].includes(event.toolName) || event.isError) return;
    const content = event.content ?? [];
    // Text-only: an image read can't be line-trimmed.
    if (content.length === 0 || content.some((c) => c.type !== "text")) return;
    const text = content.map((c) => (c.type === "text" ? c.text : "")).join("");

    const usage = ctx.getContextUsage();
    if (!usage?.contextWindow) return;

    const trim = shouldTrimRead({
      contentChars: text.length,
      currentTokens: usage.tokens,
      contextWindow: usage.contextWindow,
    });
    if (!trim) return;

    ctx.ui.notify(
      `Pion: that tool output (~${estimateTokens(text.length)} tokens) would have overflowed the context, so it was trimmed to the remaining context budget.`,
      "info",
    );
    return {
      content: [
        {
          type: "text" as const,
          text: budgetedExcerpt(text, readBudget(usage.tokens, usage.contextWindow)),
        },
      ],
    };
  });
}
