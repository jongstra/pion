import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// /context — passthrough to the VENDORED context CLI (never a PATH lookup).
// It runs in the host pi process, outside the bash sandbox. That is deliberate
// and safe: slash commands are user-typed (the agent cannot invoke them), so
// an install here is the user's own egress — equivalent to running the CLI in
// another terminal. The agent's bash can only `context query/list` installed
// docs offline (~/.context is sandbox-readable, not writable); installs go
// through this command or `pion-context` outside pion.

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CONTEXT_BIN = join(PKG_ROOT, "node_modules", ".bin", "context");

const SUBCOMMANDS = ["install", "add", "remove", "list", "browse", "query"];

/**
 * Names of installed doc packages, e.g. "python/docs@main" (empty on any
 * failure). Completions call this on EVERY keystroke, so it must never block:
 * spawning `context list` (~200ms, synchronous) froze the editor while
 * typing/backspacing. The store layout is trivial — one
 * <group>__<name>@<version>.db file per package — so read it directly.
 */
function installedPackages(): string[] {
  try {
    return readdirSync(join(homedir(), ".context", "packages"))
      .filter((f) => f.endsWith(".db"))
      .map((f) => f.slice(0, -3).replace("__", "/"));
  } catch {
    return [];
  }
}

/** Org-curated install suggestions from templates/context-packages.txt (cached — keystroke path). */
let curatedCache: string[] | undefined;
function curatedPackages(): string[] {
  if (curatedCache) return curatedCache;
  try {
    const lines = readFileSync(join(PKG_ROOT, "templates", "context-packages.txt"), "utf8");
    const names: string[] = [];
    for (const raw of lines.split("\n")) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const parts = line.split(/\s+/);
      if (parts[0] === "install" && parts[1]) names.push(parts[1]);
    }
    curatedCache = names;
  } catch {
    curatedCache = [];
  }
  return curatedCache;
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand("context", {
    description:
      "Manage offline API docs the agent can read: /context install|add|remove|list|browse|query …",
    getArgumentCompletions: (prefix: string) => {
      const [head = "", ...rest] = prefix.split(/\s+/);
      // Still typing the subcommand.
      if (rest.length === 0 && !prefix.endsWith(" ")) {
        return SUBCOMMANDS.filter((s) => s.startsWith(head)).map((s) => ({
          // Arg-taking subcommands complete WITH the trailing space: pi's
          // editor never re-opens suggestions on a typed space (only letters,
          // backspace, and Tab re-trigger), so landing the cursor after the
          // space means the user's next letter — or a bare Tab — pops the
          // package list instead of a dead zone.
          value: s === "list" ? s : s + " ",
          label: s,
        }));
      }
      const argPrefix = rest.join(" ");
      // Package-name completion: installed names for remove/query, the
      // org-curated list for install. Deliberately NO live registry lookups
      // here — completions must not cause network traffic on keystrokes; use
      // `/context browse <name>` for registry discovery.
      const pool =
        head === "remove" || head === "query"
          ? installedPackages()
          : head === "install"
            ? curatedPackages()
            : [];
      return pool
        .filter((p) => p.startsWith(argPrefix))
        .map((p) => ({ value: `${head} ${p}`, label: p }));
    },
    handler: async (args, ctx) => {
      const argv = (args ?? "").trim().split(/\s+/).filter(Boolean);
      if (argv.length === 0) {
        ctx.ui.notify(
          "Usage: /context <install|add|remove|list|browse|query> …\n" +
            "Discover packages: /context browse <name> or the registry:\n" +
            "https://github.com/neuledge/context/tree/main/registry\n" +
            "Anything not in the registry: /context add <git-url|llms.txt-url>",
          "info",
        );
        return;
      }
      if (!existsSync(CONTEXT_BIN)) {
        ctx.ui.notify(
          `Vendored context CLI missing at ${CONTEXT_BIN} — re-run 'sh install.sh' ` +
            "(or 'npm install' in a dev checkout).",
          "error",
        );
        return;
      }
      // Source builds can take minutes; announce start, then report the tail.
      ctx.ui.notify(`context ${argv.join(" ")} — running (installs may take a few minutes)…`, "info");
      await new Promise<void>((resolve) => {
        const child = spawn(CONTEXT_BIN, argv, { stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        child.stdout.on("data", (d: Buffer) => (out += d.toString()));
        child.stderr.on("data", (d: Buffer) => (out += d.toString()));
        child.on("close", (code) => {
          const tail = out.trim().split("\n").slice(-20).join("\n") || "(no output)";
          ctx.ui.notify(tail, code === 0 ? "info" : "error");
          resolve();
        });
        child.on("error", (err) => {
          ctx.ui.notify(`context failed to start: ${err.message}`, "error");
          resolve();
        });
      });
    },
  });
}
