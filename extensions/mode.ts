import { parseArgs, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { audit } from "../lib/audit.mjs";
import { applyMode, effectiveMode, getMode, openModeAllowed, repoStateNotice, requestRestart, searchEnabled } from "../lib/mode.mjs";

// Web tools (extensions/web.ts) is loaded by the LAUNCHER, not here: lib/launcher.mjs
// starts pi with --no-extensions and passes -e flags for Pion plus — in
// restricted and open modes (not closed) — the bundled websearch package. A
// running pi cannot change its -e set, so switching mode writes
// a restart marker and shuts pi down; the launcher recomputes the set and
// resumes the exact session with --session-id <id> (--continue only as
// fallback when the marker has no id).

type Mode = "closed" | "restricted" | "open";

// applyMode, plus the one thing it can do that the user must hear about: a
// saved project sandbox.json that did not parse is unrepairable, so it is rebuilt from
// the base profile and anything hand-added to it is gone. Both call sites
// report it — a mode switch can be the first thing to touch a file that was
// hand-edited mid-session.
function applyModeReporting(ctx: ExtensionContext, mode: Mode): void {
  if (!applyMode(ctx.cwd, mode).corrupt) return;
  ctx.ui.notify(
    "This project's saved sandbox.json did not parse and was rebuilt from the Pion base profile: " +
      "any domains or paths you had added to it by hand are gone. Re-add them and " +
      "check the JSON is valid.",
    "warning",
  );
}

function setStatus(ctx: ExtensionContext, mode: Mode): void {
  const text =
    mode === "open"
      ? ctx.ui.theme.fg("warning", "🌐 Pion: OPEN, public internet")
      : mode === "restricted"
        ? ctx.ui.theme.fg("accent", "🌐 Pion: restricted, curated web + search")
        : ctx.ui.theme.fg("accent", "🔒 Pion: closed, only your own model");
  ctx.ui.setStatus("pion-mode", text);
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", async (_event, ctx) => {
    const mode = effectiveMode(ctx.cwd);
    // Only a saved "open" that a policy file forbids differs: it is saved as restricted below.
    if (mode !== getMode(ctx.cwd)) {
      ctx.ui.notify(
        "Open mode is forbidden by a policy file (/sandbox names it). Reverting this repo to restricted.",
        "warning",
      );
    }
    // No restart needed after (re)materializing the project sandbox.json: session_start
    // handlers run sequentially in package.json extension order, and Pion
    // is listed after mode.ts — its SandboxManager.initialize() reads the config
    // fresh AFTER applyMode wrote it (and per-call guards re-read it anyway).
    applyModeReporting(ctx, mode);
    const notice = repoStateNotice(ctx.cwd);
    if (notice) ctx.ui.notify(notice, "warning");
    setStatus(ctx, mode);
  });

  pi.registerCommand("mode", {
    description: "Show or switch Pion mode: /mode [closed|restricted|open]",
    getArgumentCompletions: (prefix: string) =>
      [
        { value: "closed", label: "closed", description: "only your own model and hosts you listed, no web search" },
        { value: "restricted", label: "restricted", description: "curated dev/data domains + web search" },
        { value: "open", label: "open", description: "public internet, web search and fetch, highest exfiltration risk" },
      ].filter((m) => m.value.startsWith(prefix)),
    handler: async (args, ctx) => {
      const target = args?.trim();
      const current = effectiveMode(ctx.cwd);

      if (!target) {
        ctx.ui.notify(`Pion mode for this repo: ${current}. Use /sandbox to see domains and exceptions.`, "info");
        return;
      }
      if (target !== "closed" && target !== "restricted" && target !== "open") {
        ctx.ui.notify(`Unknown mode "${target}". Use /mode closed, restricted, or open.`, "error");
        return;
      }
      if (target === "open" && !openModeAllowed(ctx.cwd)) {
        ctx.ui.notify("Open mode is forbidden here by a policy file (/sandbox names it).", "error");
        return;
      }
      if (target === current && target === getMode(ctx.cwd)) {
        ctx.ui.notify(`Already in ${current} mode`, "info");
        return;
      }
      // A session id alone cannot restore an in-memory conversation.
      const saved = !!ctx.sessionManager.getSessionFile();
      // Include other branches, but ignore setup entries like the system prompt.
      const dropsChat = !saved && ctx.sessionManager.getEntries().some(entry =>
        entry.type === "message" && entry.message.role !== "system");
      // /resume can open a saved file, but the launcher still keeps --no-session.
      const noSession = parseArgs(process.argv.slice(2)).noSession;
      const restart = saved && !noSession ? "Pion will try to resume your saved chat." : "A new chat starts.";
      const warnings = [];
      if (target === "restricted" && current === "closed") {
        warnings.push(
          "Loads DuckDuckGo search (web_search only) and allowlists a curated set of\n" +
            "dev/data domains (GitHub, GitLab, PyPI, Hugging Face, Google Drive, …).\n" +
            "Saved domain exceptions also apply. New domains require permission.",
        );
      } else if (target === "open") {
        warnings.push(
          "The agent can reach the public internet. An injected page could trick it\n" +
            "into sending project data to another site. Private hosts still need\n" +
            "explicit permission. Denials and secret guards stay active.\n" +
            "Run /mode closed or /mode restricted to limit access again.",
        );
      }
      if (dropsChat) warnings.push("Restarting will discard this unsaved conversation.");
      if (saved && noSession) warnings.push("With --no-session, this saved chat won't reopen automatically.");
      if (warnings.length) {
        if (!ctx.hasUI) {
          ctx.ui.notify("Mode unchanged. Switching requires confirmation.\n" + warnings.join("\n"), "warning");
          return;
        }
        warnings.push(`This setting persists for this repo. Pion will restart. ${restart}`);
        const label = target === "open" ? "OPEN" : target;
        if (!await ctx.ui.confirm(`Switch this repo to ${label} mode?`, warnings.join("\n"))) return;
      }

      applyModeReporting(ctx, target);
      audit(ctx.cwd, 'mode', { from: current, to: target });
      if (target === 'closed') ctx.ui.notify('Domain exceptions are suspended in closed mode. Saved exceptions resume in restricted/open mode.', 'info');
      setStatus(ctx, target);
      // Search tools load/unload only when crossing the closed boundary.
      const searchNote =
        searchEnabled(target) === searchEnabled(current)
          ? "adjusting network reach"
          : searchEnabled(target)
            ? "loading web search"
            : "unloading web search";
      ctx.ui.notify(
        `Pion mode → ${target}. Restarting pi (${searchNote}). ${restart}`,
        "info",
      );
      // Pass the session id so the launcher resumes THIS session (or starts
      // fresh if it was never persisted) — never some older session.
      requestRestart(ctx.cwd, ctx.sessionManager.getSessionId());
      ctx.shutdown();
    },
  });
}
