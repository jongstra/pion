import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { applyMode, getMode, openModeAllowed, requestRestart } from "../lib/mode.mjs";

// Websearch (pi-native-search) is loaded by the LAUNCHER, not here: bin/pion
// starts pi with --no-extensions and passes -e flags for Pion plus — in open
// mode only — the bundled websearch package. A running pi cannot change its
// -e set, so switching mode writes .pi/pion-restart and shuts pi down; the
// launcher recomputes the set and resumes the exact session with
// --session-id <id> (--continue only as fallback when the marker has no id).

function setStatus(ctx: ExtensionContext, mode: string): void {
  const text =
    mode === "open"
      ? ctx.ui.theme.fg("warning", "🌐 Pion: OPEN — websearch enabled")
      : ctx.ui.theme.fg("accent", "🔒 Pion: restricted");
  ctx.ui.setStatus("pion-mode", text);
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", async (_event, ctx) => {
    let mode = getMode(ctx.cwd);
    if (mode === "open" && !openModeAllowed(ctx.cwd)) {
      mode = "restricted";
      ctx.ui.notify(
        "Open mode is forbidden by .pi/policy.json — reverting this repo to restricted.",
        "warning",
      );
    }
    // No restart needed after (re)materializing .pi/sandbox.json: session_start
    // handlers run sequentially in package.json extension order, and pi-sandbox
    // is listed after mode.ts — its SandboxManager.initialize() reads the config
    // fresh AFTER applyMode wrote it (and per-call guards re-read it anyway).
    applyMode(ctx.cwd, mode);
    setStatus(ctx, mode);
  });

  pi.registerCommand("mode", {
    description: "Show or switch Pion mode: /mode [open|restricted]",
    getArgumentCompletions: (prefix: string) =>
      [
        {
          value: "open",
          label: "open",
          description: "enable websearch (DuckDuckGo) — quick restart, session resumes",
        },
        {
          value: "restricted",
          label: "restricted",
          description: "org default: no web access",
        },
      ].filter((m) => m.value.startsWith(prefix)),
    handler: async (args, ctx) => {
      const target = args?.trim();
      const current = getMode(ctx.cwd);

      if (!target) {
        ctx.ui.notify(`Pion mode for this repo: ${current}`, "info");
        return;
      }
      if (target !== "open" && target !== "restricted") {
        ctx.ui.notify(`Unknown mode "${target}". Use /mode open or /mode restricted.`, "error");
        return;
      }
      if (target === current) {
        ctx.ui.notify(`Already in ${current} mode`, "info");
        return;
      }
      if (target === "open") {
        if (!openModeAllowed(ctx.cwd)) {
          ctx.ui.notify("Open mode is forbidden for this repo (.pi/policy.json).", "error");
          return;
        }
        const ok = await ctx.ui.confirm(
          "Enable open mode for this repo?",
          "Loads websearch (web_search + web_fetch via DuckDuckGo; its domains get allowlisted).\n" +
            "Fetched web content is untrusted input; bash gating stays active.\n" +
            "Needs a quick pi restart — your session resumes automatically.\n" +
            "Persists for this repo until you run /mode restricted.",
        );
        if (!ok) return;
      }

      applyMode(ctx.cwd, target);
      setStatus(ctx, target);
      ctx.ui.notify(
        `Pion mode → ${target}. Restarting pi to ${target === "open" ? "load" : "unload"} websearch — the session resumes automatically…`,
        "info",
      );
      // Pass the session id so the launcher resumes THIS session (or starts
      // fresh if it was never persisted) — never some older session.
      requestRestart(ctx.cwd, ctx.sessionManager.getSessionId());
      ctx.shutdown();
    },
  });
}
