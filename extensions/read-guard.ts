import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  HEAD_LINES,
  countLines,
  estimateTokens,
  firstLines,
  shouldTrimRead,
  trimmedReadMessage,
} from "../lib/read-guard.mjs";

// Context-overflow guard for `read`, adapted from little-coder (MIT): pi's
// read returns up to ~2000 lines per call, and on a small-context model one
// oversized result can evict earlier conversation from the window. When a
// read result would overflow, swap it (via tool_result) for the file's first
// 30 lines plus instructions to grep / read a narrower range. A no-op for
// models with room to spare.
export default function (pi: ExtensionAPI) {
  pi.on("tool_result", async (event, ctx) => {
    if (event.toolName !== "read" || event.isError) return;
    const content = event.content ?? [];
    // Text-only: an image read can't be line-trimmed.
    if (content.length === 0 || content.some((c) => c.type !== "text")) return;
    const text = content.map((c) => (c.type === "text" ? c.text : "")).join("");

    const usage = ctx.getContextUsage();
    if (!usage?.contextWindow) return;

    const lineCount = countLines(text);
    const trim = shouldTrimRead({
      contentChars: text.length,
      currentTokens: usage.tokens,
      contextWindow: usage.contextWindow,
      lineCount,
    });
    if (!trim) return;

    ctx.ui.notify(
      `Pion: that read (~${estimateTokens(text.length)} tokens) would have overflowed the context — trimmed to the first ${HEAD_LINES} lines.`,
      "info",
    );
    return {
      content: [
        {
          type: "text" as const,
          text:
            firstLines(text, HEAD_LINES) +
            "\n\n" +
            trimmedReadMessage({
              shownLines: HEAD_LINES,
              totalLines: lineCount,
              estTokens: estimateTokens(text.length),
              contextWindow: usage.contextWindow,
            }),
        },
      ],
    };
  });
}
