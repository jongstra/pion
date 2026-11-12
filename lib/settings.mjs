import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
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
 * True when the file exists but does not parse. readJson deliberately hides
 * that case behind its fallback, which is fine for reading and wrong for
 * OVERWRITING: reconcile would read a corrupt hand edit as "no profile yet"
 * and replace it with the base profile, discarding the user's own entries
 * without a word. Callers that rewrite a user-editable file check this first
 * so they can say what they are about to discard.
 * @param {string} path
 * @returns {boolean}
 */
export function isCorruptJson(path) {
  if (!existsSync(path)) return false;
  try {
    JSON.parse(readFileSync(path, "utf8"));
    return false;
  } catch {
    return true;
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
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    const mode = existsSync(path) ? statSync(path).mode & 0o777 : 0o600;
    writeFileSync(temp, JSON.stringify(obj, null, 2) + "\n", { encoding: "utf8", mode, flag: "wx" });
    renameSync(temp, path);
  } finally { try { unlinkSync(temp); } catch {} }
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
  // Migrations must preserve malformed user input for the config loader to
  // diagnose, rather than crashing or silently replacing it.
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return false;
  const packages = settings.packages ?? [];
  if (!Array.isArray(packages)) return false;
  const next = packages.filter(
    (/** @type {string|{source: string}} */ p) => !suffixes.some((s) => sourceOf(p).endsWith(s)),
  );
  if (next.length === packages.length) return false;
  writeJson(settingsPath, { ...settings, packages: next });
  return true;
}

/**
 * Widen single-star `enabledModels` globs to globstars so they match
 * namespaced model ids. pi filters models through this allowlist with
 * minimatch, whose `*` does NOT cross a `/`: `lmstudio/*` matches
 * `lmstudio/bonsai-8b` but not `lmstudio/google/gemma-4-12b`. A model that
 * falls out of scope is silently dropped and startup falls back to the first
 * in-scope model — the wrong one. Rewrite any trailing lone-segment star
 * (`.../*`, optionally with a `:thinking` suffix) to `.../**`. Idempotent:
 * `.../**` is left untouched. Returns true iff the file was changed.
 * @param {string} settingsPath
 * @returns {boolean}
 */
export function widenModelGlobs(settingsPath) {
  const settings = readJson(settingsPath, {});
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return false;
  const models = settings.enabledModels;
  if (!Array.isArray(models)) return false;
  let changed = false;
  const next = models.map((/** @type {unknown} */ entry) => {
    if (typeof entry !== "string") return entry;
    // A `/` then a lone `*` at end-of-string or before a `:thinking` suffix.
    const widened = entry.replace(/\/\*(?=$|:)/, "/**");
    if (widened !== entry) changed = true;
    return widened;
  });
  if (!changed) return false;
  writeJson(settingsPath, { ...settings, enabledModels: next });
  return true;
}

// A policy file an administrator can place for every project on the machine.
// Keep it root-owned: Pion reads it, and never writes or relocates it.
export const MACHINE_POLICY_PATH = "/etc/pion/policy.json";

/** Security policy is optional, but malformed policy must never mean permission.
 * @param {string} path @param {string} label
 * @returns {{allowOpenMode?: boolean, secretGuard?: "prompt"|"block"}} */
function readPolicyFile(path, label) {
  if (!existsSync(path)) return {};
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        (value.allowOpenMode !== undefined && typeof value.allowOpenMode !== "boolean") ||
        (value.secretGuard !== undefined && !["prompt", "block"].includes(value.secretGuard))) throw new Error();
    return value;
  } catch { throw new Error(`Pion: invalid ${label}; repair it before starting or changing mode.`); }
}

/**
 * The policy in force for a project: its own optional .pi/policy.json combined
 * with the machine-wide file. Either can only tighten, so the stricter value
 * of each setting wins: open mode is forbidden when either forbids it, and the
 * secret guard blocks when either asks for "block".
 * @param {string} cwd @param {string} [machinePath]
 * @returns {{allowOpenMode?: boolean, secretGuard?: "prompt"|"block", machine?: boolean}}
 */
export function readPolicy(cwd, machinePath = MACHINE_POLICY_PATH) {
  const project = readPolicyFile(join(cwd, ".pi", "policy.json"), ".pi/policy.json");
  if (!existsSync(machinePath)) return project;
  const machine = readPolicyFile(machinePath, machinePath);
  /** @type {ReturnType<typeof readPolicy>} */
  const policy = { ...project, machine: true };
  if (machine.allowOpenMode === false) policy.allowOpenMode = false;
  if (machine.secretGuard === "block") policy.secretGuard = "block";
  return policy;
}
