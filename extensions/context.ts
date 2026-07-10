import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CustomEditor } from "@earendil-works/pi-coding-agent";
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
      `/context search <library>, or the index: ${REGISTRY_URL}`,
  },
  search: {
    blurb: "search the registry by library name, e.g. search react",
    usage:
      "Usage: /context search <name>   (a library name: react, fastapi, npm/next …)\n" +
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
 * add/search stay empty — free-form URLs / registry names we cannot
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

// pi's editor closes the completion popup after a Tab applies and never
// reopens it on its own (only typed letters/backspace re-trigger). For
// /context that made every Tab a dead end: after completing the command name
// you don't see the subcommands, after completing a subcommand you don't see
// the package names. pi's sanctioned fix is a custom editor component
// (setEditorComponent + subclassing the exported CustomEditor — the same
// class pi uses by default): after a Tab that leaves the input as
// "/context " or "/context <sub> ", chain straight into the next completion
// stage. Feature-detected: if a future pi pin renames the internal trigger,
// this degrades to the Enter-opens-a-picker flow instead of breaking.
class ContextChainEditor extends CustomEditor {
  handleInput(data: string): void {
    super.handleInput(data);
    if (data !== "\t") return;
    if (!/^\/context(?: \S+)? $/.test(this.getText())) return;
    (this as unknown as { tryTriggerAutocomplete?: () => void }).tryTriggerAutocomplete?.();
  }
}

export default function (pi: ExtensionAPI) {
  let editorInstalled = false;
  pi.on("session_start", async (_event, ctx) => {
    if (editorInstalled) return;
    if (typeof (CustomEditor as unknown) !== "function") return;
    const proto = CustomEditor.prototype as unknown as { tryTriggerAutocomplete?: unknown };
    if (typeof proto.tryTriggerAutocomplete !== "function") return;
    ctx.ui.setEditorComponent?.(
      (tui, theme, keybindings) => new ContextChainEditor(tui, theme, keybindings),
    );
    editorInstalled = true;
  });

  pi.registerCommand("context", {
    description:
      "Manage offline API docs the agent can read: /context install|add|remove|list|search|query …",
    getArgumentCompletions: (prefix: string) => {
      const [head = "", ...rest] = prefix.split(/\s+/);
      // Clean two-stage flow: the popup lists subcommands (with blurbs);
      // package names appear at the argument stage. pi's editor cannot
      // reopen a popup after a Tab applies, so the stranded state after
      // tab-completing a subcommand is handled by the HANDLER: Enter on a
      // bare install/remove/query opens a native picker list instead.
      if (rest.length === 0 && !prefix.endsWith(" ")) {
        return SUBCOMMANDS.filter((s) => s.startsWith(head)).map((s) => ({
          value: s === "list" ? s : s + " ",
          label: s,
          description: SUBCOMMAND_HELP[s].blurb,
        }));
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
          "Usage: /context <install|add|remove|list|search|query> …\n" +
            SUBCOMMANDS.map((s) => `  ${s.padEnd(8)} ${SUBCOMMAND_HELP[s].blurb}`).join("\n"),
          "info",
        );
        return;
      }
      const [sub, ...subArgs] = argv;
      const help = SUBCOMMAND_HELP[sub];
      const showUsage = () => {
        if (!help?.usage) return;
        const installed = installedPackages();
        ctx.ui.notify(
          help.usage
            .replace("{installed}", installed.length ? installed.join(", ") : "(none yet)")
            .replace("{catalog}", CATALOG.map((e) => e.names[0]).join(", ") || "(none)"),
          "info",
        );
      };
      // Enter on a bare install/remove/query opens a native picker: the
      // completion popup cannot reopen after a Tab applies, so this is where
      // tab-completing a subcommand lands. Cancelling (or a UI-less mode,
      // where select resolves undefined) falls back to usage text. The
      // picked values feed argv so the normal run path below applies.
      if (sub === "install" && subArgs.length === 0) {
        const installed = new Set(installedPackages().map((p) => p.replace(/@.*$/, "")));
        const pool = CATALOG.filter((e) => !installed.has(e.installName));
        if (pool.length === 0) {
          ctx.ui.notify(
            "Everything in the catalog is installed. Registry packages: " +
              `/context install <ecosystem>/<name> — index: ${REGISTRY_URL}`,
            "info",
          );
          return;
        }
        const choice = await ctx.ui.select(
          "Install offline docs (for the agent to query)",
          pool.map((e) => `${e.names[0]} — ${e.blurb}`),
        );
        if (!choice) return showUsage();
        subArgs.push(choice.split(" — ")[0]);
      } else if (sub === "remove" && subArgs.length === 0) {
        const choice = await ctx.ui.select("Remove doc package", installedPackages());
        if (!choice) return showUsage();
        subArgs.push(choice);
      } else if (sub === "query" && subArgs.length < 2) {
        const pkg =
          subArgs[0] ?? (await ctx.ui.select("Query docs of", installedPackages()));
        if (!pkg) return showUsage();
        const topic = await ctx.ui.input("Search topic", "e.g. asyncio task groups");
        if (!topic) return showUsage();
        subArgs.length = 0;
        subArgs.push(pkg, topic);
      } else if (help?.usage && subArgs.length === 0 && sub !== "list") {
        // Free-form subcommands (search, add): nothing to enumerate — teach.
        showUsage();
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
      // never by researching a git URL. (subArgs may have come from the
      // picker above, so rebuild the arg list rather than reusing argv.)
      // `search` is Pion's name for the CLI's `browse` verb.
      const cliSub = sub === "search" ? "browse" : sub;
      let runArgs = [cliSub, ...subArgs];
      let catalogResolved = false;
      if (sub === "install") {
        const entry = resolveCatalog(CATALOG, subArgs[0] ?? "");
        if (entry) {
          runArgs = entry.args;
          catalogResolved = true;
        }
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
            (cliSub === "browse" && /No packages found/i.test(out)) ||
            (sub === "install" && code !== 0 && !catalogResolved);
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
                "\nNot in Pion's catalog (bare '/context install' lists it), and the registry" +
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
