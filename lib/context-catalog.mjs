import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

/**
 * @typedef {{names: string[], blurb: string, args: string[], installName: string, version?: string}} CatalogEntry
 * installName is the id the entry lands under locally ("python/docs" — the
 * --name value for add recipes, the registry id without ecosystem for
 * install recipes), used to mark entries as already installed.
 */

/** The installer checks recipes before npm ci, so this cannot import Context.
 * Match its local package labels, including scoped names and Git release tags.
 * @param {string[]} args @param {string} fallback */
function packageLabel(args, fallback) {
  const { positionals: [verb, source, version], values } = parseArgs({
    args, strict: false, allowPositionals: true,
    options: { name: { type: "string" }, tag: { type: "string" }, "pkg-version": { type: "string" }, server: { type: "string" } },
  });
  if (verb === "install" && source) {
    const name = source.replace(/^[^/]*\//, "");
    const at = name.lastIndexOf("@");
    return at > 0 ? { installName: name.slice(0, at), version: name.slice(at + 1) } : { installName: name, version };
  }
  const option = (/** @type {string} */ key) => typeof values[key] === "string" ? values[key] : undefined;
  const tag = option("tag"), at = tag?.lastIndexOf("@") ?? -1;
  const release = at > 0 ? tag?.slice(at + 1) : tag?.replace(/^v/, "");
  return { installName: option("name") ?? fallback, version: option("pkg-version") ?? release };
}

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
    entries.push({ names, blurb: parts[1], args, ...packageLabel(args, names[0]) });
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

/** Both the installer and /context skip an unpinned package at any version,
 * but a specific tag or version must match exactly.
 * @param {CatalogEntry[]} entries @param {string[]} installed name@version pairs */
export function missingDocPackages(entries, installed) {
  const present = new Set();
  for (const spec of installed) {
    const at = spec.lastIndexOf("@");
    if (at <= 0) continue;
    present.add(spec);
    present.add(spec.slice(0, at));
  }
  return entries.filter(({ installName, version }) =>
    !present.has(version ? `${installName}@${version}` : installName));
}

/** Resolve optional installer docs using the same recipes as /context install.
 * @param {string} pkgRoot @param {string} selection @returns {CatalogEntry[]} */
export function selectDocPackages(pkgRoot, selection) {
  if (selection === 'none') return [];
  const catalog = loadCatalog(pkgRoot);
  if (selection === 'default') {
    return readFileSync(join(pkgRoot, 'templates/context-packages.txt'), 'utf8')
      .split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#'))
      .map(recipe => {
        const entry = catalog.find(entry => entry.args.join(' ') === recipe);
        if (!entry) throw new Error(`Default doc recipe is missing from context-catalog.txt: ${recipe}`);
        return entry;
      });
  }
  return [...new Set(selection.split(',').map(name => {
    const entry = resolveCatalog(catalog, name);
    if (!entry) throw new Error(`Unknown doc collection "${name}". Choose none, default, or: ${catalog.map(entry => entry.names[0]).join(', ')}`);
    return entry;
  }))];
}
