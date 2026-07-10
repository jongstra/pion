import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * @typedef {{names: string[], blurb: string, args: string[], installName: string}} CatalogEntry
 * installName is the id the entry lands under locally ("python/docs" — the
 * --name value for add recipes, the registry id without ecosystem for
 * install recipes), used to mark entries as already installed.
 */

/**
 * Parse templates/context-catalog.txt: `names | blurb | context args` lines.
 * Returns [] when the file is missing or empty — callers degrade gracefully.
 * @param {string} pkgRoot
 * @returns {CatalogEntry[]}
 */
export function loadCatalog(pkgRoot) {
  let text;
  try {
    text = readFileSync(join(pkgRoot, "templates", "context-catalog.txt"), "utf8");
  } catch {
    return [];
  }
  const entries = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split("|").map((p) => p.trim());
    if (parts.length < 3) continue;
    const names = parts[0].split(",").map((n) => n.trim().toLowerCase()).filter(Boolean);
    const args = parts[2].split(/\s+/).filter(Boolean);
    if (names.length === 0 || args.length === 0) continue;
    const nameFlag = args.indexOf("--name");
    const installName =
      nameFlag !== -1 && args[nameFlag + 1]
        ? args[nameFlag + 1]
        : args[0] === "install" && args[1]
          ? args[1].replace(/^[^/]*\//, "")
          : names[0];
    entries.push({ names, blurb: parts[1], args, installName });
  }
  return entries;
}

/**
 * Find a catalog entry by canonical name or alias (case-insensitive).
 * @param {CatalogEntry[]} catalog
 * @param {string} name
 * @returns {CatalogEntry|undefined}
 */
export function resolveCatalog(catalog, name) {
  const n = name.trim().toLowerCase();
  return catalog.find((e) => e.names.includes(n));
}
