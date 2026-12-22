import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { alreadyRepaired, assistantText, looksLikeAttemptedToolCall, rejectedDoubles, repairMessage, retryContext } from "../lib/tool-call-repair.mjs";

// Ask the model once to re-issue a tool call its server could not parse.
// Why this exists, and why it is one message rather than a rewrite, is in
// lib/tool-call-repair.mjs; what to send and whether to send it is decided
// there, so it can be tested without a UI.
const CUSTOM_TYPE = "pion-tool-call-repair";

// A retry is a fresh draw from a prompt without the failed turn, and nothing
// ran, so a few are cheap. In one session Glimmer 1.5 sent three such replies
// before a valid call.
const MAX_DOUBLED_TURNS = 4;

export default function (pi: ExtensionAPI) {
  let noted = false;
  let doubledTurns = 0;
  const registered = () => pi.getAllTools().map(tool => tool.name);

  // Unknown structured calls fail before tool_call. Pi records the error
  // and continues on its own. Never execute an inferred name or queue a
  // second follow-up. Stop a loop only after its errors were recorded.
  pi.on("agent_start", () => { doubledTurns = 0; });
  pi.on("turn_end", ({ message, toolResults }, ctx) => {
    const failed = rejectedDoubles(message, toolResults, pi.getActiveTools(), registered());
    doubledTurns = failed ? doubledTurns + 1 : 0;
    if (doubledTurns < MAX_DOUBLED_TURNS) return;
    ctx.abort();
    ctx.ui.notify(`Pion stopped after ${doubledTurns} consecutive replies with invalid doubled tool names. None of those calls ran.`, "warning");
  });

  pi.on("context_with_system", (event) => {
    const messages = retryContext(event.messages, pi.getActiveTools(), registered());
    if (messages) return { messages };
  });

  pi.on("message_end", ({ message }, ctx) => {
    // Let Pi handle errors and aborts. Never retry a reply with a parsed call.
    if (message.role !== "assistant" || message.stopReason !== "stop") return;
    if (message.content.some(block => block.type === "toolCall")) return;
    if (!looksLikeAttemptedToolCall(assistantText(message), pi.getActiveTools())) return;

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
