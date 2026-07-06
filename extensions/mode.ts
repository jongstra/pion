import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { applyMode, getMode, openModeAllowed } from "../lib/mode.mjs";

// Packages that load ONLY in open mode. Restricted mode removes them from
// project settings so they are genuinely not loaded — websearch (its HTTP
// bypasses the bash sandbox) and pi-mem (it passively writes session activity
// to the shared ~/.pi-mem outside the sandbox).
function openModePackages(): string[] {
  const require = createRequire(import.meta.url);
  const resolve = (envVar: string, pkg: string) =>
    process.env[envVar] ?? dirname(require.resolve(`${pkg}/package.json`));
  return [
    resolve("PION_SEARCH_PKG", "pi-native-search"),
    resolve("PION_MEM_PKG", "pi-mem"),
  ];
}

function setStatus(ctx: ExtensionContext, mode: string): void {
  const text =
    mode === "open"
      ? ctx.ui.theme.fg("warning", "🌐 Pion: OPEN — websearch enabled")
      : ctx.ui.theme.fg("accent", "🔒 Pion: restricted");
  ctx.ui.setStatus("pion-mode", text);
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", async (event, ctx) => {
    let mode = getMode(ctx.cwd);
    if (mode === "open" && !openModeAllowed(ctx.cwd)) {
      mode = "restricted";
      ctx.ui.notify(
        "Open mode is forbidden by .pi/policy.json — reverting this repo to restricted.",
        "warning",
      );
    }
    const { changed } = applyMode(ctx.cwd, mode, openModePackages());
    setStatus(ctx, mode);
    if (changed && event.reason === "startup") {
      ctx.ui.notify(
        "Pion (re)materialized this repo's sandbox profile. Restart pi to apply it fully.",
        "warning",
      );
    }
  });

  pi.registerCommand("mode", {
    description: "Show or switch Pion mode: /mode [open|restricted]",
    getArgumentCompletions: (prefix: string) =>
      ["open", "restricted"]
        .filter((m) => m.startsWith(prefix))
        .map((m) => ({ value: m, label: m })),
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
          "Loads websearch (DuckDuckGo, domains allowed) and pi-mem persistent memory.\n" +
            "Fetched web content is untrusted input; bash gating stays active.\n" +
            "pi-mem records session activity to ~/.pi-mem (local, shared with pi).\n" +
            "Persists for this repo until you run /mode restricted.",
        );
        if (!ok) return;
      }

      applyMode(ctx.cwd, target, openModePackages());
      setStatus(ctx, target);
      ctx.ui.notify(`Pion mode → ${target}. Reloading extensions…`, "info");
      await ctx.reload();
    },
  });
}
