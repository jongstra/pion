import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { normalizeToolPath, resolveToolPath, agentDirectory } from "../lib/paths.mjs";
import { GUARDED_TOOLS, canonicalKey, isSecretPath, resolveGuardMode, matchesDeniedPath } from "../lib/guard.mjs";
import { isGitProtectedPath } from "../lib/sandbox-policy.mjs";
import { loadOrgConfig } from "../lib/profiles.mjs";
import { getMode } from "../lib/mode.mjs";
import { effectivePolicy } from "../lib/policy.mjs";
import { readPolicy } from "../lib/settings.mjs";
import { policyDenial } from "../lib/permissions.mjs";

export default function (pi: ExtensionAPI) {
  // Session-scoped allowances, memory only — reset on restart, not agent-readable.
  // Keyed by tool + path: allowing a read must not silently allow a later write.
  const sessionAllowed = new Set<string>();

  // Direct path checks cover all file tools; recursive search adds per-entry
  // exclusions in search.ts. Bash is covered by the OS sandbox.
  const guardedTools = new Set(GUARDED_TOOLS);

  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName === "web_fetch" && getMode(ctx.cwd) !== "open") {
      return { block: true, reason: "Pion: web_fetch requires open mode. The user can review /mode open; a domain exception does not enable this tool." };
    }
    if (!guardedTools.has(event.toolName)) return;
    // grep/find/ls default to cwd when `path` is omitted — nothing explicit
    // to check here; sandbox.ts checks the root and search.ts excludes descendants.
    // pi's coding-agent tools name it `path`; its harness/beta variants use
    // `file_path`, and pi's own renderers already read either. Accepting both
    // costs nothing and means a tool set that switches naming cannot walk
    // straight past the guard.
    const input = event.input as { path?: unknown; file_path?: unknown };
    const path = typeof input.path === "string" ? input.path : input.file_path;
    if (typeof path !== "string") return;
    // Normalize the very same input the executor receives, checking both the
    // lexical name and symlink target before replacing the tool argument.
    let normalized: string;
    try {
      normalized = resolveToolPath(path, ctx.cwd);
      const lexical = normalizeToolPath(path, ctx.cwd);
      const roots = [agentDirectory(), join(ctx.cwd, ".pi")];
      if ((event.toolName === "write" || event.toolName === "edit") &&
          roots.some(root => [root, resolveToolPath(root, ctx.cwd)].some(r =>
            [lexical, normalized].some(p => p === r || p.startsWith(r + "/"))))) {
        return { block: true, reason: `Pion: write access to "${normalized}" is blocked because it is in a Pion configuration or policy directory. Permission exceptions cannot override this protection.` };
      }
      if ((event.toolName === "write" || event.toolName === "edit") &&
          [lexical, normalized].some(p => isGitProtectedPath(p, ctx.cwd))) {
        return { block: true, reason: `Pion: write access to "${normalized}" is blocked: git hooks, git config and the .git entry run code outside the sandbox when you next use git. Change them yourself if needed.` };
      }
      input.path = normalized;
      if (typeof input.file_path === "string") input.file_path = normalized;
    } catch {
      return { block: true, reason: `Pion: cannot safely resolve file path "${path}". Check the path or symlink before retrying.` };
    }
    const config = effectivePolicy(ctx.cwd);
    const writing = event.toolName === 'write' || event.toolName === 'edit';
    const denies = writing ? config.filesystem.denyWrite : config.filesystem.denyRead;
    if (matchesDeniedPath(path, ctx.cwd, denies)) {
      return { block: true, reason: `Pion: ${policyDenial(writing ? 'write' : 'read', normalized)}` };
    }
    if (!isSecretPath(path, ctx.cwd) && !isSecretPath(normalized, ctx.cwd)) return;

    const policy = readPolicy(ctx.cwd);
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
