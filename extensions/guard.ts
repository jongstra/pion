import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { canonicalKey, isSecretPath, resolveGuardMode } from "../lib/guard.mjs";
import { loadOrgConfig } from "../lib/profiles.mjs";
import { readJson } from "../lib/settings.mjs";

export default function (pi: ExtensionAPI) {
  // Session-scoped allowances, memory only — reset on restart, not agent-readable.
  // Keyed by tool + path: allowing a read must not silently allow a later write.
  const sessionAllowed = new Set<string>();

  // pi 0.80.3 ships seven built-in tools. bash is covered by the OS sandbox
  // layer; every other tool takes a filesystem `path` and runs unsandboxed in
  // the host process, so all of them are gated here — including the search
  // tools (grep/find/ls), which can surface secret file contents or listings.
  // Revisit this set on every pi pin bump.
  const guardedTools = new Set(["read", "edit", "write", "grep", "find", "ls"]);

  pi.on("tool_call", async (event, ctx) => {
    if (!guardedTools.has(event.toolName)) return;
    // grep/find/ls default to cwd when `path` is omitted — nothing explicit
    // to check then (recursive traversal is a documented limitation).
    const path = (event.input as { path?: unknown }).path;
    if (typeof path !== "string") return;
    if (!isSecretPath(path, ctx.cwd)) return;

    const policy = readJson(join(ctx.cwd, ".pi", "policy.json"), {});
    const mode = resolveGuardMode(policy, loadOrgConfig());

    if (mode === "prompt") {
      const key = `${event.toolName}:${canonicalKey(path, ctx.cwd)}`;
      if (sessionAllowed.has(key)) return;
      // No UI (print/RPC modes): fail closed rather than silently allowing.
      if (ctx.hasUI) {
        const ok = await ctx.ui.confirm(
          "Secret file access",
          `The agent wants to ${event.toolName} "${path}", which matches an org secret pattern.\n` +
            `Allow ${event.toolName} for this session? (Allowances are per tool, memory-only, and reset when pi exits.)`,
        );
        if (ok) {
          sessionAllowed.add(key);
          return;
        }
      }
      return {
        block: true,
        reason: ctx.hasUI
          ? `Pion: access to secret file "${path}" was denied by the user.`
          : `Pion: "${path}" matches an org secret pattern and no UI is available to ask — failing closed.`,
      };
    }

    return {
      block: true,
      reason: `Pion: "${path}" matches an org secret pattern — access is blocked by policy and never prompted.`,
    };
  });
}
