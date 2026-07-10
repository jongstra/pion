import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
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

const REGISTRY_URL = "https://github.com/neuledge/context/tree/main/registry";

// One-line blurb (shown in the completion popup) and usage text (shown when
// the subcommand is submitted without its arguments) per subcommand. The
// editor cannot reopen the suggestion popup after a Tab completes, so the
// popup teaches the shape up front and Enter-on-a-bare-subcommand explains
// instead of erroring.
const SUBCOMMAND_HELP: Record<string, { blurb: string; usage?: string }> = {
  query: {
    blurb: "search installed docs: query <package> <topic>",
    usage:
      "Usage: /context query <package> <topic>\n" +
      "  e.g. /context query python/docs@main 'asyncio task groups'\n" +
      "Installed packages: {installed}",
  },
  install: {
    blurb: "install a doc package from the registry, e.g. install npm/react",
    usage:
      "Usage: /context install <ecosystem>/<name> [version]   e.g. /context install npm/react\n" +
      `Find names: /context browse <name>, or the index: ${REGISTRY_URL}`,
  },
  browse: {
    blurb: "search the registry by library name, e.g. browse react",
    usage:
      "Usage: /context browse <name>   (a library name: react, fastapi, npm/next …)\n" +
      "Languages/tools (python, rust, kubernetes …) are usually not registry packages —\n" +
      `check the index (${REGISTRY_URL})\n` +
      "or install from source: Enter on '/context add' shows an example.",
  },
  add: {
    blurb: "index docs from a git repo or llms.txt website",
    usage:
      "Usage: /context add <git-url> --path <docs-dir> --name <group>/<name> --tag <branch>\n" +
      "   or: /context add <https-url>   (site must publish llms.txt)\n" +
      "  e.g. /context add https://github.com/pallets/flask --path docs --name pip/flask --tag main",
  },
  remove: {
    blurb: "remove an installed doc package",
    usage: "Usage: /context remove <package>\nInstalled packages: {installed}",
  },
  list: { blurb: "show installed doc packages" },
};
const SUBCOMMANDS = Object.keys(SUBCOMMAND_HELP);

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

// No completion pool for `install`/`add`/`browse`: their arguments are
// free-form registry names or URLs we cannot enumerate locally (the org seed
// list is add-based source builds, not installable registry names), and
// completions must never do network lookups on keystrokes — discovery is
// `/context browse <name>` or the registry index on GitHub.

export default function (pi: ExtensionAPI) {
  pi.registerCommand("context", {
    description:
      "Manage offline API docs the agent can read: /context install|add|remove|list|browse|query …",
    getArgumentCompletions: (prefix: string) => {
      const [head = "", ...rest] = prefix.split(/\s+/);
      // Still typing the subcommand. pi's editor cannot reopen a popup after
      // a completion is applied (space and Tab are dead there; only letters
      // and backspace re-trigger), so a two-stage subcommand→package flow
      // strands the user after the first Tab. Instead, expand subcommands
      // with enumerable arguments into full "subcommand package" combos: the
      // popup stays open while typing/arrowing, and ONE Tab completes
      // everything. Keep plain entries at the empty prefix (discoverability)
      // and for free-form subcommands.
      if (rest.length === 0 && !prefix.endsWith(" ")) {
        if (head === "") {
          return SUBCOMMANDS.map((s) => ({
            value: s === "list" ? s : s + " ",
            label: s,
            description: SUBCOMMAND_HELP[s].blurb,
          }));
        }
        const items: { value: string; label: string; description?: string }[] = [];
        for (const s of SUBCOMMANDS.filter((s) => s.startsWith(head))) {
          const pool = s === "remove" || s === "query" ? installedPackages() : [];
          if (pool.length > 0) {
            items.push(
              ...pool.map((p) => ({
                value: `${s} ${p}`,
                label: `${s} ${p}`,
                description: s === "query" ? "→ then type your search topic" : undefined,
              })),
            );
          } else {
            items.push({
              value: s === "list" ? s : s + " ",
              label: s,
              description: SUBCOMMAND_HELP[s].blurb,
            });
          }
        }
        return items;
      }
      const argPrefix = rest.join(" ");
      // Package-name completion from the installed set (remove/query only).
      const pool = head === "remove" || head === "query" ? installedPackages() : [];
      return pool
        .filter((p) => p.startsWith(argPrefix))
        .map((p) => ({ value: `${head} ${p}`, label: p }));
    },
    handler: async (args, ctx) => {
      const argv = (args ?? "").trim().split(/\s+/).filter(Boolean);
      if (argv.length === 0) {
        ctx.ui.notify(
          "Usage: /context <install|add|remove|list|browse|query> …\n" +
            SUBCOMMANDS.map((s) => `  ${s.padEnd(8)} ${SUBCOMMAND_HELP[s].blurb}`).join("\n"),
          "info",
        );
        return;
      }
      // Submitting a subcommand without its arguments shows usage instead of
      // a CLI error — the completion popup cannot reopen after a Tab, so
      // Enter on a bare subcommand is where users land when unsure.
      const [sub, ...subArgs] = argv;
      const help = SUBCOMMAND_HELP[sub];
      const missingArgs =
        (sub === "query" && subArgs.length < 2) || (sub !== "query" && subArgs.length === 0);
      if (help?.usage && missingArgs) {
        const installed = installedPackages();
        ctx.ui.notify(
          help.usage.replace("{installed}", installed.length ? installed.join(", ") : "(none yet)"),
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
          let tail = out.trim().split("\n").slice(-20).join("\n") || "(no output)";
          // A browse miss is technically correct but useless on its own: the
          // registry indexes libraries by package name, so languages/tools
          // (python, rust, kubernetes …) are usually absent even though their
          // docs are obtainable — often already installed locally via the org
          // seed. Answer the question the user actually asked.
          if (sub === "browse" && /No packages found/i.test(out)) {
            const term = (subArgs[0] ?? "").toLowerCase().replace(/^[^/]*\//, "");
            const local = term
              ? installedPackages().filter((p) => p.toLowerCase().includes(term))
              : [];
            if (local.length > 0) {
              tail +=
                `\nAlready installed locally: ${local.join(", ")}` +
                `\n  → /context query ${local[0]} '<topic>'`;
            }
            tail +=
              "\nNote: the registry indexes libraries by package name (react, fastapi, npm/next);" +
              "\nlanguage and tool docs are usually not on it. Check the index:" +
              `\n  ${REGISTRY_URL}` +
              "\nor install from source — Enter on '/context add' shows an example.";
          }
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
