import { existsSync, mkdirSync, realpathSync, writeFileSync, renameSync, unlinkSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { visible } from "./display.mjs";
import { agentDirectory, present, readSettingsFile } from "./paths.mjs";

/**
 * Read a JSON file with fallback for missing or corrupt data
 * @param {string} path
 * @param {any} fallback
 * @returns {any}
 */
export function readJson(path, fallback) {
  const read = readJsonChecked(path);
  return read.found ? read.value : fallback;
}

/**
 * A JSON file, read once, with what readJson hides behind its fallback:
 * `corrupt` when the file is there and does not parse. That is fine for
 * reading and wrong for OVERWRITING: reconcile would read a corrupt hand edit
 * as "no profile yet" and replace it with the base profile, discarding the
 * user's own entries without a word. Whoever rebuilds a saved profile, or
 * changes an entry in one, reads it this way (mode.mjs, exceptions.mjs): to
 * say what it discards, or to leave the file as it is.
 * @param {string} path
 * @returns {{ found: boolean, value: any, corrupt: boolean }} `value`: null unless found
 */
export function readJsonChecked(path) {
  if (!existsSync(path)) return { found: false, value: null, corrupt: false };
  try {
    return { found: true, value: JSON.parse(readSettingsFile(path)), corrupt: false };
  } catch {
    return { found: false, value: null, corrupt: true };
  }
}

/**
 * Write object to JSON file, creating parent directories as needed
 * @param {string} path
 * @param {any} obj
 * @returns {void}
 */
export function writeJson(path, obj) {
  writeText(path, JSON.stringify(obj, null, 2) + "\n");
}

/** Replace a settings file whole, keeping its permissions.
 * @param {string} path @param {string} text */
export function writeText(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    const mode = existsSync(path) ? statSync(path).mode & 0o777 : 0o600;
    writeFileSync(temp, text, { encoding: "utf8", mode, flag: "wx" });
    renameSync(temp, path);
  } finally { try { unlinkSync(temp); } catch {} }
}

/** A missing file starts empty. A damaged file cannot be updated.
 * @param {string} path @returns {{found: boolean, value: Record<string, any>} | undefined} */
export function settingsRecord(path) {
  const read = readJsonChecked(path);
  if (read.corrupt || read.found && !isRecord(read.value)) return;
  return { found: read.found, value: read.value ?? {} };
}

/**
 * Change settings in a JSON file the user edits too. A file that does not
 * parse is left alone: replacing it would discard what they wrote.
 * @param {string} path @param {(settings: Record<string, any>) => void} change
 * @returns {boolean} false when the file does not hold settings
 */
export function updateJson(path, change) {
  const read = settingsRecord(path);
  if (!read) return false;
  const next = structuredClone(read.value);
  change(next);
  if (!isDeepStrictEqual(next, read.value)) writeJson(read.found ? realpathSync(path) : path, next);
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
  let changed = false;
  updateJson(settingsPath, (settings) => {
    if (!Array.isArray(settings.enabledModels)) return;
    settings.enabledModels = settings.enabledModels.map((entry) => {
      // A `/` then a lone `*` at end-of-string or before a `:thinking` suffix.
      const widened = typeof entry === "string" ? entry.replace(/\/\*(?=$|:)/, "/**") : entry;
      changed ||= widened !== entry;
      return widened;
    });
  });
  return changed;
}

/** The settings for a slow model server: how long a response may stay silent,
 * and whether a failed request is sent again. Pion's values are in its template. */
const REQUEST_SETTINGS = ["httpIdleTimeoutMs", "retry"];
/** Which of Pion's values for them a settings file has been given. The
 * template carries the number: raise it there when its values change. */
const DEFAULTS_MARK = "_pionRequestDefaults";
const isRecord = (/** @type {unknown} */ value) => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Give a settings file Pion's request settings, from its template.
 * The template is only copied when there is no settings file, so a file from
 * before it had them, or one written by hand, leaves pi at its own defaults:
 * five minutes for a silent response and three retries. A local server that
 * reads a long conversation says nothing for longer than that; pi then gives
 * up, sends the whole prompt again, and fails after the third time.
 *
 * A file that has not been given the template's present values gets them,
 * whatever it says: an earlier default of Pion's, a short limit picked in pi's
 * settings menu and a value someone chose look the same from here. That
 * happens once (the file is marked), and what was replaced is reported, so a
 * user who wants other values sets them again and keeps them. After that only
 * what is missing is added. Settings the template does not name are never
 * touched. A file that is missing or does not parse is left alone: the first
 * is copied whole by the caller, the second is pi's to report.
 * @param {string} settingsPath @param {string} templatePath
 * @returns {{ added: string[], replaced: { name: string, was: unknown }[] }} settings by name (`retry.maxRetries`)
 */
export function refreshRequestSettings(settingsPath, templatePath) {
  const read = readJsonChecked(settingsPath), template = readJson(templatePath, {});
  /** @type {string[]} */ const added = [];
  /** @type {{ name: string, was: unknown }[]} */ const replaced = [];
  if (!read.found || !isRecord(read.value) || !isRecord(template)) return { added, replaced };
  const next = structuredClone(read.value), mark = template[DEFAULTS_MARK];
  const behind = typeof mark === "number" && !(typeof next[DEFAULTS_MARK] === "number" && next[DEFAULTS_MARK] >= mark);
  const give = (/** @type {Record<string, any>} */ target, /** @type {Record<string, any>} */ source, prefix = "") => {
    for (const [key, value] of Object.entries(source)) {
      const name = prefix + key;
      if (!Object.hasOwn(target, key)) { target[key] = structuredClone(value); added.push(name); }
      else if (isRecord(value) && isRecord(target[key])) give(target[key], value, `${name}.`);
      else if (behind && JSON.stringify(target[key]) !== JSON.stringify(value)) {
        replaced.push({ name, was: target[key] });
        target[key] = structuredClone(value);
      }
    }
  };
  give(next, Object.fromEntries(REQUEST_SETTINGS.filter(key => Object.hasOwn(template, key)).map(key => [key, template[key]])));
  if (behind) next[DEFAULTS_MARK] = mark;
  // Where the file really is: the user may keep it elsewhere, with a link here.
  if (behind || added.length) writeJson(realpathSync(settingsPath), next);
  return { added, replaced };
}

/** What the launcher and the installer say after refreshRequestSettings, or
 * nothing. @param {ReturnType<typeof refreshRequestSettings>} done @returns {string[]} */
export function refreshNotes({ added, replaced }) {
  return [
    ...(replaced.length ? [`replaced: ${replaced.map(({ name, was }) => `${name} (was ${JSON.stringify(was)})`).join(", ")}`,
      "this happens once: set other values afterwards and they stay"] : []),
    ...(added.length ? [`added: ${added.join(", ")}`] : []),
  ];
}

// A policy file an administrator can place for every project on the machine.
// Keep it root-owned: Pion reads it, and never writes or relocates it.
export const MACHINE_POLICY_PATH = "/etc/pion/policy.json";
/** A policy file of the user's own, for all their projects. It lies in Pion's
 * config folder, which the agent can neither read nor write. */
const userPolicyPath = () => join(agentDirectory(), "policy.json");

export class InvalidPolicyError extends Error {
  /** @param {string} label */
  constructor(label) {
    const problem = `Pion: invalid ${visible(label.replaceAll("\n", "\\n"))}. Repair the file`;
    super(`${problem}, then run /sandbox-enable or restart Pion.`);
    this.startupMessage = `${problem} and restart Pion.`;
  }
}

/** Security policy is optional, but malformed policy must never mean permission.
 * A link that leads nowhere is something (`present`): a policy that cannot be
 * read must not count as none.
 * @param {string} path @param {string} label
 * @returns {{allowOpenMode?: boolean, allowGitRemote?: boolean, secretGuard?: "prompt"|"block", protectHome?: boolean}|undefined} */
function readPolicyFile(path, label) {
  if (!present(path)) return undefined;
  try {
    const value = JSON.parse(readSettingsFile(path).replace(/^\uFEFF/, ""));
    if (!isRecord(value) ||
        (value.allowOpenMode !== undefined && typeof value.allowOpenMode !== "boolean") ||
        (value.allowGitRemote !== undefined && typeof value.allowGitRemote !== "boolean") ||
        (value.secretGuard !== undefined && !["prompt", "block"].includes(value.secretGuard)) ||
        (value.protectHome !== undefined && typeof value.protectHome !== "boolean")) throw new Error();
    return value;
  } catch { throw new InvalidPolicyError(label); }
}

/**
 * The policy in force for a project: its own optional .pi/policy.json combined
 * with the user's file and the machine-wide one. Each can only tighten, so the
 * stricter value of each setting wins: open mode is forbidden when one file
 * forbids it, the secret guard blocks when one asks for "block", and home
 * content is protected when one asks for it.
 * @param {string} cwd @param {string} [machinePath] @param {string} [userPath]
 * @returns {{allowOpenMode?: boolean, allowGitRemote?: boolean, secretGuard?: "prompt"|"block", protectHome?: boolean, files: string[]}}
 *   `files`: the policy files that exist, for display
 */
export function readPolicy(cwd, machinePath = MACHINE_POLICY_PATH, userPath = userPolicyPath()) {
  const project = readPolicyFile(join(cwd, ".pi", "policy.json"), ".pi/policy.json");
  /** @type {ReturnType<typeof readPolicy>} */
  const policy = { ...project, files: project ? [".pi/policy.json"] : [] };
  for (const path of [userPath, machinePath]) {
    const wider = readPolicyFile(path, path);
    if (!wider) continue;
    policy.files.push(path);
    if (wider.allowOpenMode === false) policy.allowOpenMode = false;
    if (wider.allowGitRemote === false) policy.allowGitRemote = false;
    if (wider.secretGuard === "block") policy.secretGuard = "block";
    if (wider.protectHome === true) policy.protectHome = true;
  }
  return policy;
}
