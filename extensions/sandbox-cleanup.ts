import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { SandboxManager } from "@carderne/sandbox-runtime";

// Per-command cleanup of the sandbox's mount-point artifacts.
//
// On Linux the OS sandbox (bwrap) can only deny a *non-existent* path by
// bind-mounting /dev/null over a materialized mount point — an empty file it
// creates in the working repo (e.g. .bashrc, .gitconfig, .git/config). These
// are meant to be swept by SandboxManager.cleanupAfterCommand() after each
// command, but pi-sandbox 0.4.3 never calls it: it only force-cleans on a
// permission grant, session_shutdown, or /sandbox-disable. So the placeholders
// accumulate and persist for the whole session, cluttering the repo (most
// visible on WSL, where an abrupt teardown also skips the process-exit sweep).
//
// We reinstate the intended per-command cleanup by calling it ourselves when
// the sandboxed bash tool finishes. cleanupAfterCommand() is a no-op on macOS
// (Seatbelt uses policy rules, not mounts) and when nothing is tracked, and it
// shares module state with pi-sandbox (same @carderne/sandbox-runtime
// singleton), so it cleans the very files pi-sandbox's wrap created. Remove
// once a pinned pi-sandbox calls cleanupAfterCommand itself.
export default function (pi: ExtensionAPI) {
  pi.on("tool_execution_end", (event) => {
    // Only bash goes through the OS sandbox wrap; other tools never create
    // mount points. Matching the name keeps the active-sandbox accounting
    // paired 1:1 with the wraps pi-sandbox performs.
    if (event.toolName !== "bash") return;
    try {
      SandboxManager.cleanupAfterCommand();
    } catch {
      // Cleanup is best-effort — the process-exit and reset() sweeps remain as
      // backstops. Never let a housekeeping failure disrupt the session.
    }
  });
}
