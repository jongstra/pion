import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

// Overwrite guard, pattern adapted from little-coder (MIT): `write` refuses
// paths that already exist and redirects the model to `edit`. This blocks the
// small-model failure mode of "rewriting" a file with a shorter hallucinated
// copy — the most destructive common agent mistake — and models recover from
// the structured refusal by switching to edit nearly universally
// (little-coder measured this across the Aider Polyglot benchmark).
// Creating new files is unaffected.
export default function (pi: ExtensionAPI) {
  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "write") return;
    const path = (event.input as { path?: unknown }).path;
    if (typeof path !== "string") return;
    if (!existsSync(resolve(ctx.cwd, path))) return;
    return {
      block: true,
      reason:
        `Pion: write refused — "${path}" already exists, and write would replace the whole file.\n` +
        `\n` +
        `write is for creating NEW files. To change an existing file, use edit:\n` +
        `  {"name": "edit", "input": {"path": "${path}", "edits": [{"oldText": "<exact current text>", "newText": "<replacement>"}]}}\n` +
        `\n` +
        `If you don't know the file's current content, read it first — oldText must match the ` +
        `file exactly (including whitespace) and should include 2-3 surrounding lines so it is ` +
        `unique. Use one edits[] entry per change. Do NOT retry write; it will be refused again.`,
    };
  });
}
