// When a small model writes a tool call its server cannot parse, the server
// hands the attempt to pi as ordinary text. pi's loop ends on the first
// assistant reply carrying no structured tool call, with no retry and no
// setting, so the run stops mid-task and the user has to type "continue".
// Frontier models rarely do this; the small local models Pion is built for do
// it often, and SGLang and vLLM both parse strictly.
//
// Pion answers with one message, not by rewriting what the model said.
// message_end can replace the finalized assistant message, which would allow
// turning the text into a real tool call, and that is refused on purpose: the
// host would be parsing agent-controlled text into a tool invocation the model
// never validly made, and the transcript would no longer say what the model
// actually produced.
//
// The decisions live here so they are testable without a UI; the extension
// only gathers the inputs and sends the message.

/** Only visible text counts, never reasoning or structured tool arguments.
 * @param {import('@earendil-works/pi-ai').AssistantMessage} reply */
export function assistantText(reply) {
  return reply.content.filter(block => block.type === "text").map(block => block.text).join("\n");
}

/**
 * Tags a chat template emits around a tool call. A reply that failed to parse
 * usually still carries the opening tag, because the server gave up on the
 * contents rather than on the markup. Matched as plain substrings: the text is
 * agent-controlled, so no pattern that could backtrack runs over it.
 */
const CALL_TAGS = [
  "<tool_call>", "</tool_call>", "<|tool_call|>", "<|tool_call_begin|>",
  "<|tool_calls_section_begin|>", "<function=", "<function_call>",
  "<|python_tag|>", "<invoke name=",
];

/** The longest tag, so a tag straddling the seam between the two scanned ends
 * is not cut in half. */
const LONGEST_TAG = Math.max(...CALL_TAGS.map((tag) => tag.length));

/**
 * The ways a template puts a tool's name next to its call syntax. A name has
 * to appear in one of these shapes, not merely somewhere in the reply: tool
 * names are short English words, so a bare substring test matched `ls` inside
 * "false", `read` inside "already" and `find` inside "finding", which made the
 * name clause do no narrowing at all.
 * @param {string} name
 * @returns {string[]}
 */
const nameInCallPosition = (name) => [`"${name}"`, `'${name}'`, `=${name}`, `>${name}`, `.${name}`];

/** How much of a reply is examined, from each end. A reply may be as long as
 * the model's whole output limit; an attempted call sits at one end or the
 * other, so a bounded look is enough and keeps the work constant. */
export const SCAN_CHARS = 4096;

/**
 * The head and tail of a string, in one piece. Short strings come back whole.
 * @param {string} text
 * @param {number} chars
 * @returns {string}
 */
function ends(text, chars) {
  const reach = chars + LONGEST_TAG;
  return text.length <= reach * 2 ? text : text.slice(0, reach) + "\n" + text.slice(-reach);
}

/**
 * Whether a reply with no structured tool call looks like an attempt at one.
 *
 * Deliberately narrow, and narrow in a way the code really performs: it needs
 * a template's call markup AND an active tool's name in a position a template
 * would put it (quoted, or after `=`, `>` or `.`). Both halves are needed. The
 * markup alone fires on a reply that discusses tool-call syntax, including a
 * reply about this very file; a name alone fires on ordinary prose, because
 * tool names are short English words.
 *
 * It is still a heuristic, and it can still be wrong in both directions. A
 * false positive costs one model call and one notice; a miss costs the user
 * the word "continue", which is what happens today anyway. Replies that merely
 * contain JSON are left alone on purpose: a well-formed call object with no
 * markup is indistinguishable from a model quoting one.
 * @param {string} text the assistant reply's text
 * @param {string[]} activeTools names declared to the model, from pi.getActiveTools()
 * @returns {boolean}
 */
export function looksLikeAttemptedToolCall(text, activeTools) {
  if (typeof text !== "string" || text.length === 0) return false;
  const window = ends(text, SCAN_CHARS);
  if (!CALL_TAGS.some((tag) => window.includes(tag))) return false;
  return activeTools.some((name) =>
    typeof name === "string" && name.length > 0 &&
    nameInCallPosition(name).some((shape) => window.includes(shape)));
}

/**
 * Whether this run already carried a repair message, so the model has had its
 * one extra attempt. Counted from the conversation rather than from a variable
 * kept beside it, because the conversation is what the model actually saw and
 * it survives a session switch.
 *
 * The window is everything after the last message the USER really sent. Repair
 * messages keep role "custom" in a session projection (only pi's own
 * conversion to provider format flattens them to "user"), so they do not close
 * the window themselves.
 * @param {{role?: string, customType?: string}[]} messages a session projection's messages
 * @param {string} customType the repair message's own type
 * @returns {boolean}
 */
export function alreadyRepaired(messages, customType) {
  if (!Array.isArray(messages)) return false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role === "user") return false;
    if (message?.role === "custom" && message.customType === customType) return true;
  }
  return false;
}

/**
 * What the model is told. It names the failure, says what to do, and says what
 * to do instead if the model meant to stop, so a reply that was genuinely
 * final can end the run on the next turn rather than bouncing.
 * @returns {string}
 */
export function repairMessage() {
  return [
    "Your last reply contained what looks like a tool call, but it did not arrive as one:",
    "the server could not parse it and passed it through as plain text, so nothing ran.",
    "",
    "Re-issue it as a real tool call. Keep the arguments as valid JSON, with every string",
    "quoted and every brace closed, and send the call on its own rather than inside prose",
    "or a code fence.",
    "",
    "If you were not calling a tool and your last reply was your final answer, say so in",
    "one short sentence and stop.",
  ].join("\n");
}

/** @typedef {import("@earendil-works/pi-agent-core").AgentMessage} AgentMessage */

// A retry is a fresh draw from a prompt without the failed turn, and nothing
// ran, so a few are cheap. In one session Glimmer 1.5 sent three such replies
// before a valid call.
export const MAX_DOUBLED_TURNS = 4;

/**
 * An active flat tool's name, doubled. A registered dotted tool is real even
 * when it is inactive, so it never counts.
 * @param {string} name
 * @param {string[]} active
 * @param {string[]} registered
 */
export function isDoubledName(name, active, registered) {
  return !active.includes(name) && !registered.includes(name) &&
    active.some(tool => tool && !tool.includes(".") && name === tool + "." + tool);
}

/**
 * The system message with a fixed instruction for the immediate retry.
 * @template {{ content: string | { type: "text", text: string }[] }} T
 * @param {T} system
 * @returns {T}
 */
export function withRetryNote(system) {
  const note = "\n\nUnknown tool. Nothing ran. Use the exact name from the available tools. " +
    "Do not add a namespace or repeat the name. Send a fresh tool call if needed.";
  const content = typeof system.content === "string" ? system.content + note :
    [...system.content, { type: /** @type {const} */ ("text"), text: note }];
  return { ...system, content };
}

/**
 * Recognize a turn in which pi rejected every call for a nonexistent doubled
 * name. A batch with any other call or outcome must stay visible, so one
 * sibling that differs rejects the match.
 * @param {AgentMessage} message
 * @param {AgentMessage[]} results the tool results or a full conversation
 * @param {string[]} active
 * @param {string[]} registered
 * @param {number} [offset] index of the first expected result
 * @returns {number} the number of rejected calls, or 0 if the turn does not match
 */
export function rejectedDoubles(message, results, active, registered, offset = 0) {
  if (message.role !== "assistant") return 0;
  let count = 0;
  for (const block of message.content) {
    if (block.type !== "toolCall") continue;
    const { name, id } = block;
    const result = results[offset + count];
    if (result?.role !== "toolResult" || result.isError !== true) return 0;
    if (!id || id !== result.toolCallId || name !== result.toolName) return 0;
    if (!isDoubledName(name, active, registered)) return 0;
    const [error] = result.content;
    if (result.content.length !== 1 || error?.type !== "text" || error.text !== `Tool ${name} not found`) return 0;
    count++;
  }
  return count;
}

/**
 * Replaying a failed turn teaches some models to repeat the same name.
 * Omit only those turns from the provider copy. Keep the system sections,
 * tool declarations and all other results. No attempted arguments or model
 * text are ever inserted into the system prompt.
 * @param {AgentMessage[]} messages
 * @param {string[]} active
 * @param {string[]} registered
 * @returns {AgentMessage[] | undefined}
 */
export function retryContext(messages, active, registered) {
  const system = messages[0];
  if (system?.role !== "system") return;
  // This runs on every model request. Inspect adjacent results in place
  // and start a copy only when a whole turn actually needs to be omitted.
  /** @type {AgentMessage[] | undefined} */
  let kept;
  for (let i = 1; i < messages.length; i++) {
    const message = messages[i];
    const count = rejectedDoubles(message, messages, active, registered, i + 1);
    if (!count) {
      kept?.push(message);
      continue;
    }
    kept ??= messages.slice(0, i);
    i += count;
    if (i === messages.length - 1) kept[0] = withRetryNote(system);
  }
  return kept;
}
