import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadCatalog, resolveCatalog } from "../lib/context-catalog.mjs";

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

// Curated language/library catalog (templates/context-catalog.txt): the
// primary management UX. Users think "install java docs", not "research a
// git URL" — catalog names resolve to known-good recipes. Cached: the file
// is immutable during a session and completions run per keystroke.
const CATALOG = loadCatalog(PKG_ROOT);

// One-line blurb (shown in the completion popup) and usage text (shown when
// the subcommand is submitted without its arguments) per subcommand, in
// user-priority order: managing doc packages comes first — the docs exist
// for the AGENT to query; humans mostly install/remove them. The editor
// cannot reopen the suggestion popup after a Tab completes, so the popup
// teaches the shape up front and Enter-on-a-bare-subcommand explains instead
// of erroring.
const SUBCOMMAND_HELP: Record<string, { blurb: string; usage?: string }> = {
  install: {
    blurb: "install docs by language/library name, e.g. install python",
    usage:
      "Usage: /context install <name>\n" +
      "Catalog (tab-completes): {catalog}\n" +
      "Registry packages work too: /context install npm/react — find them with\n" +
      `/context browse <library>, or the index: ${REGISTRY_URL}`,
  },
  browse: {
    blurb: "search the registry by library name, e.g. browse react",
    usage:
      "Usage: /context browse <name>   (a library name: react, fastapi, npm/next …)\n" +
      "For languages, try the catalog first: /context install <tab>\n" +
      "The search can miss packages that do exist — the full index is at\n" +
      `${REGISTRY_URL}`,
  },
  add: {
    blurb: "index docs from a git repo or llms.txt website",
    usage:
      "Usage: /context add <git-url> --path <docs-dir> --name <group>/<name> --tag <branch>\n" +
      "   or: /context add <https-url>   (site must publish llms.txt)\n" +
      "  e.g. /context add https://github.com/pallets/flask --path docs --name pip/flask --tag main",
  },
  list: { blurb: "show installed doc packages" },
  remove: {
    blurb: "remove an installed doc package",
    usage: "Usage: /context remove <package>\nInstalled packages: {installed}",
  },
  query: {
    blurb: "search installed docs (the agent does this on its own)",
    usage:
      "Usage: /context query <package> <topic>\n" +
      "  e.g. /context query python/docs@main 'asyncio task groups'\n" +
      "Installed packages: {installed}",
  },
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

/**
 * Full "subcommand argument" completion items per subcommand: installed
 * packages for remove/query, not-yet-installed catalog entries for install.
 * add/browse stay empty — free-form URLs / registry names we cannot
 * enumerate locally, and completions never do network lookups on keystrokes.
 */
function comboItems(s: string): { value: string; label: string; description?: string }[] {
  if (s === "remove" || s === "query") {
    return installedPackages().map((p) => ({
      value: `${s} ${p}`,
      label: `${s} ${p}`,
      description: s === "query" ? "→ then type your search topic" : undefined,
    }));
  }
  if (s === "install") {
    const installed = new Set(installedPackages().map((p) => p.replace(/@.*$/, "")));
    return CATALOG.filter((e) => !installed.has(e.installName)).map((e) => ({
      value: `install ${e.names[0]}`,
      label: `install ${e.names[0]}`,
      description: e.blurb,
    }));
  }
  return [];
}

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
      const plain = (s: string) => ({
        value: s === "list" ? s : s + " ",
        label: s,
        description: SUBCOMMAND_HELP[s].blurb,
      });
      // Combos when the pool has entries, a documented plain entry otherwise
      // (fresh machine: nothing to remove/query yet; everything installed:
      // nothing left to install).
      const orPlain = (s: string) => {
        const combos = comboItems(s);
        return combos.length > 0 ? combos : [plain(s)];
      };
      if (rest.length === 0 && !prefix.endsWith(" ")) {
        if (head === "") {
          // The empty-prefix popup leads with installable packages: a Tab on
          // a bare "install " entry would strand (no popup reopen after an
          // apply), so there is no such entry — the packages ARE the menu,
          // management verbs first.
          return [
            ...orPlain("install"),
            ...["add", "browse", "list"].map(plain),
            ...orPlain("remove"),
            ...orPlain("query"),
          ];
        }
        return SUBCOMMANDS.filter((s) => s.startsWith(head)).flatMap(orPlain);
      }
      // Package-name completion: installed set for remove/query, catalog for
      // install. Values carry the full "subcommand name" (the editor replaces
      // the whole argument prefix); labels show just the name.
      const argPrefix = rest.join(" ");
      return comboItems(head)
        .filter((i) => i.value.slice(head.length + 1).startsWith(argPrefix))
        .map((i) => ({ ...i, label: i.value.slice(head.length + 1) }));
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
          help.usage
            .replace("{installed}", installed.length ? installed.join(", ") : "(none yet)")
            .replace("{catalog}", CATALOG.map((e) => e.names[0]).join(", ") || "(none)"),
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
      // Catalog names translate to their pinned recipes: `install python`
      // runs the known-good source build — users install by language name,
      // never by researching a git URL.
      let runArgs = argv;
      if (sub === "install") {
        const entry = resolveCatalog(CATALOG, subArgs[0] ?? "");
        if (entry) runArgs = entry.args;
      }
      // Source builds can take minutes; announce start, then report the tail.
      ctx.ui.notify(
        `context ${runArgs.join(" ")} — running (installs may take a few minutes)…`,
        "info",
      );
      await new Promise<void>((resolve) => {
        const child = spawn(CONTEXT_BIN, runArgs, { stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        child.stdout.on("data", (d: Buffer) => (out += d.toString()));
        child.stderr.on("data", (d: Buffer) => (out += d.toString()));
        child.on("close", (code) => {
          let tail = out.trim().split("\n").slice(-20).join("\n") || "(no output)";
          // A miss on its own is useless — answer the question the user
          // actually asked: is it in the catalog? already installed? and
          // where to look next. (The registry indexes libraries by package
          // name, so languages/tools usually miss there.)
          const missed =
            (sub === "browse" && /No packages found/i.test(out)) ||
            (sub === "install" && code !== 0 && runArgs === argv);
          if (missed) {
            const term = (subArgs[0] ?? "").toLowerCase().replace(/^[^/]*\//, "");
            const catalogHit = resolveCatalog(CATALOG, subArgs[0] ?? "");
            const local = term
              ? installedPackages().filter((p) => p.toLowerCase().includes(term))
              : [];
            if (catalogHit) {
              tail += `\nIt IS in Pion's catalog: /context install ${catalogHit.names[0]} — ${catalogHit.blurb}`;
            }
            if (local.length > 0) {
              tail += `\nAlready installed locally: ${local.join(", ")}`;
            }
            if (!catalogHit && local.length === 0) {
              tail +=
                "\nNot in Pion's catalog (/context install <tab> lists it), and the registry" +
                "\nsearch can miss packages that do exist — check the full index by name:" +
                `\n  ${REGISTRY_URL}` +
                "\n(found one? /context install <ecosystem>/<name>, e.g. install npm/playwright)" +
                "\nAnything else can be added from a docs repo: Enter on '/context add' shows how.";
            }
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
