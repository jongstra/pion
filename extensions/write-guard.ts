import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { shouldBlockWrite, writeKey, writeRefusal } from "../lib/write-guard.mjs";

// Overwrite guard, pattern adapted from little-coder (MIT). The destructive
// small-model mistake is blindly `write`-ing a file it never read — a
// hallucinated, often truncated copy that clobbers real content. So `write`
// is refused for an existing file ONLY when the model has not read or
// successfully edited it this session; once the content has passed through
// context, a wholesale rewrite is informed and allowed (this is the escape
// hatch when `edit` fails on overlapping regions). Creating new files is
// always allowed. Session-scoped, memory only — reset on restart.
export default function (pi: ExtensionAPI) {
  const seen = new Set<string>();

  // A successful read / edit / write means the model has this file's content
  // in context — mark it seen so a later write is an informed rewrite.
  // Both key spellings, for the same reason as extensions/guard.ts.
  const pathOf = (input: unknown) => {
    const i = (input ?? {}) as { path?: unknown; file_path?: unknown };
    return typeof i.path === "string" ? i.path : typeof i.file_path === "string" ? i.file_path : undefined;
  };

  pi.on("tool_result", async (event, ctx) => {
    if (event.isError) return;
    if (event.toolName !== "read" && event.toolName !== "edit" && event.toolName !== "write") return;
    const path = pathOf(event.input);
    if (path !== undefined) seen.add(writeKey(path, ctx.cwd));
  });

  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "write") return;
    const path = pathOf(event.input);
    if (path === undefined) return;
    // writeKey for BOTH checks: pi's write tool expands ~ (utils/paths.js),
    // so a plain resolve() would miss an existing ~/file and wave a blind
    // overwrite through as a "new file".
    const key = writeKey(path, ctx.cwd);
    if (!shouldBlockWrite({ exists: existsSync(key), seen: seen.has(key) })) return;
    return { block: true, reason: writeRefusal(path) };
  });
}
