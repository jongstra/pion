import { existsSync, lstatSync, mkdirSync, writeFileSync, renameSync, unlinkSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { dirname } from "node:path";
import { agentDirectory, readSettingsFile } from "./paths.mjs";

/**
 * Read a JSON file with fallback for missing or corrupt data
 * @param {string} path
 * @param {any} fallback
 * @returns {any}
 */
export function readJson(path, fallback) {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readSettingsFile(path));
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
    JSON.parse(readSettingsFile(path));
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
/** A policy file of the user's own, for all their projects. It lies in Pion's
 * config folder, which the agent can neither read nor write. */
const userPolicyPath = () => join(agentDirectory(), "policy.json");

/** Whether something is at a path. A link that leads nowhere is something: a
 * policy that cannot be read must not count as none. @param {string} path */
function there(path) {
  try { lstatSync(path); return true; }
  catch (error) { return !["ENOENT", "ENOTDIR"].includes(/** @type {NodeJS.ErrnoException} */ (error).code ?? ""); }
}

/** Security policy is optional, but malformed policy must never mean permission.
 * @param {string} path @param {string} label
 * @returns {{allowOpenMode?: boolean, secretGuard?: "prompt"|"block", protectHome?: boolean}} */
function readPolicyFile(path, label) {
  if (!there(path)) return {};
  try {
    const value = JSON.parse(readSettingsFile(path).replace(/^\uFEFF/, ""));
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        (value.allowOpenMode !== undefined && typeof value.allowOpenMode !== "boolean") ||
        (value.secretGuard !== undefined && !["prompt", "block"].includes(value.secretGuard)) ||
        (value.protectHome !== undefined && typeof value.protectHome !== "boolean")) throw new Error();
    return value;
  } catch { throw new Error(`Pion: invalid ${label}; repair it before starting or changing mode.`); }
}

/**
 * The policy in force for a project: its own optional .pi/policy.json combined
 * with the user's file and the machine-wide one. Each can only tighten, so the
 * stricter value of each setting wins: open mode is forbidden when one file
 * forbids it, the secret guard blocks when one asks for "block", and home
 * content is protected when one asks for it.
 * @param {string} cwd @param {string} [machinePath] @param {string} [userPath]
 * @returns {{allowOpenMode?: boolean, secretGuard?: "prompt"|"block", protectHome?: boolean, files: string[]}}
 *   `files`: the policy files that exist, for display
 */
export function readPolicy(cwd, machinePath = MACHINE_POLICY_PATH, userPath = userPolicyPath()) {
  const projectPath = join(cwd, ".pi", "policy.json");
  /** @type {ReturnType<typeof readPolicy>} */
  const policy = { ...readPolicyFile(projectPath, ".pi/policy.json"), files: there(projectPath) ? [".pi/policy.json"] : [] };
  for (const path of [userPath, machinePath]) {
    if (!there(path)) continue;
    const wider = readPolicyFile(path, path);
    policy.files.push(path);
    if (wider.allowOpenMode === false) policy.allowOpenMode = false;
    if (wider.secretGuard === "block") policy.secretGuard = "block";
    if (wider.protectHome === true) policy.protectHome = true;
  }
  return policy;
}
