import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { canonicalKey, isSecretPath, resolveGuardMode } from "../lib/guard.mjs";
import { loadOrgConfig } from "../lib/profiles.mjs";
import { readJson } from "../lib/settings.mjs";

export default function (pi: ExtensionAPI) {
  // Session-scoped allowances, memory only — reset on restart, not agent-readable.
  // Keyed by tool + path: allowing a read must not silently allow a later write.
  const sessionAllowed = new Set<string>();

  pi.on("tool_call", async (event, ctx) => {
    // pi ships exactly four built-in tools (read/write/edit/bash); bash is covered by the OS sandbox layer. Revisit if pi adds file tools.
    if (event.toolName !== "read" && event.toolName !== "edit" && event.toolName !== "write") return;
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
