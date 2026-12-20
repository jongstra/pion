import { parseArguments } from "../lib/arguments.mjs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadCatalog, missingDocPackages, resolveCatalog } from "../lib/context-catalog.mjs";

// /context — passthrough to the VENDORED context CLI (never a PATH lookup).
// It runs in the host pi process, outside the bash sandbox. That is deliberate
// and safe: slash commands are user-typed (the agent cannot invoke them), so
// an install here is the user's own egress — equivalent to running the CLI in
// another terminal. The agent's bash can only `context query/list` installed
// docs offline (~/.context is sandbox-readable, not writable); installs go
// through this command or `pion-context` outside pion.

const PKG_ROOT = join(import.meta.dirname, "..");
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
      "Registry packages work too: /context install npm/react. Find them with\n" +
      `/context search <library>, or the index: ${REGISTRY_URL}`,
  },
  search: {
    blurb: "search the registry by library name, e.g. search react",
    usage:
      "Usage: /context search <name>   (a library name: react, fastapi, npm/next …)\n" +
      "For languages, try the catalog first: /context install <tab>\n" +
      "The search can miss packages that do exist. The full index is at\n" +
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
      .filter((f) => f.endsWith(".db") && !f.startsWith(".downloading-"))
      .map((f) => f.slice(0, -3).replaceAll("__", "/"));
  } catch {
    return [];
  }
}

// Keep keystrokes local. The picker and completions offer the same recipes.
const availableDocs = () => missingDocPackages(CATALOG, installedPackages());

function packageChoices(sub: string): { label: string; description?: string }[] {
  if (sub === "install") {
    return availableDocs().map(({ names, blurb }) => ({ label: names[0], description: blurb }));
  }
  if (sub === "remove" || sub === "query") {
    return installedPackages().map(label => ({
      label, description: sub === "query" ? "→ then type your search topic" : undefined,
    }));
  }
  return [];
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand("context", {
    description:
      "Manage offline API docs the agent can read: /context install|add|remove|list|search|query …",
    getArgumentCompletions: (prefix: string) => {
      const [head = "", ...rest] = prefix.split(/\s+/);
      if (rest.length === 0) {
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
      return packageChoices(head)
        .filter(({ label }) => label.startsWith(argPrefix))
        .map(item => ({ ...item, value: `${head} ${item.label}` }));
    },
    handler: async (args, ctx) => {
      let argv: string[];
      try { argv = parseArguments(args ?? ""); }
      catch (error) { ctx.ui.notify(String(error), "error"); return; }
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
        const pool = availableDocs();
        if (pool.length === 0) {
          ctx.ui.notify(
            "Everything in the catalog is installed. Registry packages: " +
              `/context install <ecosystem>/<name>. Index: ${REGISTRY_URL}`,
            "info",
          );
          return;
        }
        const choice = await ctx.ui.select(
          "Install offline docs (for the agent to query)",
          pool.map((e) => `${e.names[0]} · ${e.blurb}`),
        );
        if (!choice) return showUsage();
        subArgs.push(choice.split(" · ")[0]);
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
          `Vendored context CLI missing at ${CONTEXT_BIN}. Re-run 'sh install.sh' ` +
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
      const recipe = sub === "install" ? resolveCatalog(CATALOG, subArgs[0] ?? "") : undefined;
      if (recipe && recipe.args[0] !== "install" && subArgs.length > 1) {
        ctx.ui.notify(`${recipe.names[0]} uses a source recipe. Use /context install ${recipe.names[0]} alone or /context add with your own tag.`, "error");
        return;
      }
      const runArgs = recipe ? [...recipe.args, ...subArgs.slice(1)] : [cliSub, ...subArgs];
      // Source builds can take minutes; announce start, then report the tail.
      ctx.ui.notify(
        `context ${runArgs.join(" ")}: running (installs may take a few minutes)…`,
        "info",
      );
      await new Promise<void>((resolve) => {
        const child = spawn(CONTEXT_BIN, runArgs, { stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        for (const stream of [child.stdout, child.stderr]) {
          stream.setEncoding("utf8").on("data", chunk => { out = (out + chunk).slice(-65536); });
        }
        child.on("close", (code) => {
          if (child.pid === undefined) return; // The spawn error was already reported.
          let tail = out.trim().split("\n").slice(-20).join("\n") || "(no output)";
          // A miss on its own is useless — answer the question the user
          // actually asked: is it in the catalog? already installed? and
          // where to look next. (The registry indexes libraries by package
          // name, so languages/tools usually miss there.)
          const missed =
            (cliSub === "browse" && /No packages found/i.test(out)) ||
            (sub === "install" && code !== 0 && !recipe);
          if (missed) {
            const term = (subArgs[0] ?? "").toLowerCase().replace(/^[^/]*\//, "");
            const catalogHit = resolveCatalog(CATALOG, subArgs[0] ?? "");
            const local = term
              ? installedPackages().filter((p) => p.toLowerCase().includes(term))
              : [];
            if (catalogHit) {
              tail += `\nIt IS in Pion's catalog: /context install ${catalogHit.names[0]} (${catalogHit.blurb})`;
            }
            if (local.length > 0) {
              tail += `\nAlready installed locally: ${local.join(", ")}`;
            }
            if (!catalogHit && local.length === 0) {
              tail +=
                "\nNot in Pion's catalog (bare '/context install' lists it), and the registry" +
                "\nsearch can miss packages that do exist. Check the full index by name:" +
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
