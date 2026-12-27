import { sessionRestrictions } from '../lib/session-options.mjs';
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { GUARDED_TOOLS, REVIEW_TOOLS } from "../lib/guard.mjs";
import { toolPath } from "../lib/paths.mjs";
import { authorizeFile, fileToolPath } from "../lib/authorize.mjs";
import { addException } from "../lib/exceptions.mjs";
import { effectivePolicy } from "../lib/policy.mjs";
import { requireSandbox, sandboxState } from "../lib/sandbox-state.mjs";
import { shown } from "../lib/display.mjs";
import { audit } from "../lib/audit.mjs";

// The only place a file tool call is authorized: lib/authorize.mjs decides,
// this handler asks the user when the decision is "ask". Recursive search adds
// per-entry exclusions in search.ts. Bash is covered by the OS sandbox.
export default function (pi: ExtensionAPI) {
  const guardedTools = new Set(GUARDED_TOOLS);
  const block = (reason: string) => ({ block: true as const, reason: reason.startsWith("Pion:") ? reason : `Pion: ${reason}` });

  pi.on("tool_call", async (event, ctx) => {
    if (sessionRestrictions().review && !REVIEW_TOOLS.includes(event.toolName)) {
      return block(`Tool "${event.toolName}" is unavailable in --review. Use only the inspection tools.`);
    }
    // The mode in force: a policy file that forbids open mode turns a saved "open" into "restricted".
    if (event.toolName === "web_fetch") {
      try { await sandboxState.checkNetwork?.(); }
      catch (error) { return block(String(error)); }
    }
    if (event.toolName === "web_fetch" && effectivePolicy(ctx.cwd).mode !== "open") {
      return block("web_fetch requires open mode. The user can review /mode open; a domain exception does not enable this tool.");
    }
    if (!guardedTools.has(event.toolName)) return;
    // grep/find/ls default to cwd when the path is omitted.
    const input = event.input as { path?: unknown; file_path?: unknown };
    const named = toolPath(input);
    const allowances = sandboxState.allowances;
    try {
      const given = named === undefined ? "." : fileToolPath(event.toolName, named, ctx.cwd);
      // Each answered question is followed by a fresh decision; two questions
      // (secret, then grant) are the most one call can need.
      for (let asked = 0; asked < 4; asked++) {
        const result = authorizeFile(event.toolName, given, ctx.cwd, effectivePolicy(ctx.cwd), allowances);
        if (result.verdict === "deny") {
          audit(ctx.cwd, "deny", { tool: event.toolName, target: named ?? ".", reason: result.reason });
          return block(result.reason);
        }
        if (result.verdict === "allow") {
          // The executor receives the very path that was checked.
          if (typeof input.path === "string") input.path = result.path;
          if (typeof input.file_path === "string") input.file_path = result.path;
          return;
        }
        if (result.verdict === "ask-secret") {
          // No UI (print/RPC modes): fail closed rather than silently allowing.
          if (!ctx.hasUI) return block(`"${named}" matches a secret pattern and no UI is available to ask, so access is refused. Use a public example or ask for redacted input.`);
          const pending = sandboxState.edits.signal;
          const ok = await ctx.ui.confirm(
            "Secret file access",
            `The agent wants to ${event.toolName} ${shown(result.path)}, which matches a secret pattern.\n` +
              `Allow ${event.toolName} in this chat only? Switching chats or restarting clears this permission.`,
          );
          if (pending.aborted) return block('Permissions changed during approval. Ask again.');
          audit(ctx.cwd, ok ? "secret" : "declined", { kind: "secret", tool: event.toolName, target: result.path });
          if (!ok) return block(`access to secret file "${named}" was denied by the user.`);
          addException(ctx.cwd, allowances, { scope: "session", kind: "secret", value: result.key });
          continue;
        }
        // A grant restarts the sandbox with the new rule; refusals above need no sandbox.
        requireSandbox();
        const reason = result.kind === "write"
          ? "Atomic saves need a writable folder. Edit rule can allow the whole folder, including its other files."
          : undefined;
        const failure = sandboxState.grant
          ? await sandboxState.grant(result.kind, result.path, ctx, reason)
          : { reason: `Permission required for ${result.kind} "${result.path}", but the sandbox extension is not loaded.` };
        if (failure) return block(failure.reason);
      }
      return block(`could not settle access to "${named ?? "."}". Retry the tool call.`);
    } catch (error) {
      return block(error instanceof Error ? error.message : String(error));
    }
  });
}
