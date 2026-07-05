import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isSecretPath } from "../lib/guard.mjs";

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", async (event, ctx) => {
    // pi ships exactly four built-in tools (read/write/edit/bash); bash is covered by the OS sandbox layer. Revisit if pi adds file tools.
    if (event.toolName !== "read" && event.toolName !== "edit" && event.toolName !== "write") return;
    const path = (event.input as { path?: unknown }).path;
    if (typeof path !== "string") return;
    if (isSecretPath(path, ctx.cwd)) {
      return {
        block: true,
        reason: `Pion: "${path}" matches an org secret pattern — access is blocked and never prompted.`,
      };
    }
  });
}
