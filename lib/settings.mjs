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
 * @param {string|{source: string}} entry
 * @returns {string}
 */
const sourceOf = (entry) => (typeof entry === "string" ? entry : entry.source);

/**
 * Add a package source to settings if not already present
 * @param {string} settingsPath
 * @param {string} source
 * @returns {boolean}
 */
export function addPackage(settingsPath, source) {
  const settings = readJson(settingsPath, {});
  const packages = settings.packages ?? [];
  if (packages.some((/** @type {string|{source: string}} */ p) => sourceOf(p) === source)) return false;
  writeJson(settingsPath, { ...settings, packages: [...packages, { source }] });
  return true;
}

/**
 * Remove a package source from settings
 * @param {string} settingsPath
 * @param {string} source
 * @returns {boolean}
 */
export function removePackage(settingsPath, source) {
  const settings = readJson(settingsPath, {});
  const packages = settings.packages ?? [];
  const next = packages.filter((/** @type {string|{source: string}} */ p) => sourceOf(p) !== source);
  if (next.length === packages.length) return false;
  writeJson(settingsPath, { ...settings, packages: next });
  return true;
}
