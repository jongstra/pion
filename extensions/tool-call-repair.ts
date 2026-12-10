import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { alreadyRepaired, looksLikeAttemptedToolCall, repairMessage } from "../lib/tool-call-repair.mjs";

// Ask the model once to re-issue a tool call its server could not parse.
// Why this exists, and why it is one message rather than a rewrite, is in
// lib/tool-call-repair.mjs; what to send and whether to send it is decided
// there, so it can be tested without a UI.
const CUSTOM_TYPE = "pion-tool-call-repair";

export default function (pi: ExtensionAPI) {
  let noted = false;

  pi.on("message_end", async (event, ctx) => {
    const message = event.message as {
      role?: string;
      stopReason?: string;
      content?: unknown;
    };
    // Only a finished assistant turn that stopped of its own accord: an error
    // or an abort is pi's to retry. This also skips a turn whose server
    // reported a tool-call finish reason while parsing none, which is narrower
    // than it needs to be and is the known gap in this check.
    if (message.role !== "assistant" || message.stopReason !== "stop") return;
    const blocks = Array.isArray(message.content) ? message.content : [];
    if (blocks.some((block) => (block as { type?: string })?.type === "toolCall")) return;

    const text = blocks
      .filter((block) => (block as { type?: string })?.type === "text")
      .map((block) => (block as { text?: string }).text ?? "")
      .join("\n");
    if (!looksLikeAttemptedToolCall(text, pi.getActiveTools())) return;

    // One per user turn, counted from the conversation the model saw. Without
    // this the follow-up queue would be drained again after the reply the
    // message prompted, and a model that keeps writing unparseable calls would
    // never stop.
    // No projection means the bound cannot be read, so treat the run as
    // already repaired: an unbounded nudge is worse than a missed one.
    const projection = ctx.sessionManager?.buildSessionProjection?.();
    if (!projection || alreadyRepaired(projection.messages ?? [], CUSTOM_TYPE)) return;

    // Say it once a session. The model is being steered without the user
    // asking, and an unexplained extra request reads as a glitch.
    if (!noted) {
      noted = true;
      ctx.ui.notify(
        "Pion: that reply looks like it held a tool call the model server could not parse, " +
          "so nothing ran. Asking the model once to send it again as a real call.",
        "info",
      );
    }
    pi.sendMessage(
      { customType: CUSTOM_TYPE, content: repairMessage(), display: false },
      { deliverAs: "followUp" },
    );
  });
}
