import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Read a JSON file with fallback for missing or corrupt data
 * @param {string} path
 * @param {any} fallback
 * @returns {any}
 */
export function readJson(path, fallback) {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

/**
 * Write object to JSON file, creating parent directories as needed
 * @param {string} path
 * @param {any} obj
 * @returns {void}
 */
export function writeJson(path, obj) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(obj, null, 2) + "\n", "utf8");
}

/**
 * Source string of a package entry; "" for shapes we don't recognize (a
 * hand-edited entry without `source` must be kept, never crash the cleanup).
 * @param {unknown} entry
 * @returns {string}
 */
const sourceOf = (entry) => {
  if (typeof entry === "string") return entry;
  const source = /** @type {{source?: unknown}} */ (entry ?? {}).source;
  return typeof source === "string" ? source : "";
};

/**
 * Remove every package entry whose source ends with one of the suffixes.
 * Cleans up entries older Pion versions wrote into project settings (the
 * launcher now loads open-mode packages via -e flags instead).
 * @param {string} settingsPath
 * @param {string[]} suffixes
 * @returns {boolean}
 */
export function removePackagesBySuffix(settingsPath, suffixes) {
  const settings = readJson(settingsPath, {});
  const packages = settings.packages ?? [];
  const next = packages.filter(
    (/** @type {string|{source: string}} */ p) => !suffixes.some((s) => sourceOf(p).endsWith(s)),
  );
  if (next.length === packages.length) return false;
  writeJson(settingsPath, { ...settings, packages: next });
  return true;
}
