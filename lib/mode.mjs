import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { projectStatePath } from "./paths.mjs";
import { loadOrgConfig, reconcileSandbox, resolveProfileSymlinks } from "./profiles.mjs";
import { isCorruptJson, readJson, readPolicy, removePackagesBySuffix, writeJson } from "./settings.mjs";

/**
 * @typedef {import('./profiles.mjs').OrgDomains} OrgDomains
 */

// Open-mode packages load via launcher `-e` flags now (lib/launcher.mjs recomputes
// the set on every (re)start). Older Pion versions instead wrote package
// entries into the project settings — remove any that remain so neither pion
// nor plain pi ever loads them from a stale file.
const LEGACY_PACKAGE_SUFFIXES = ["/pi-native-search", "/pi-mem"];

// Marker file the launcher watches for, kept beside the project's mode in
// Pion's config folder (see projectStatePath): when present after pi exits, the launcher
// deletes it, recomputes the -e extension set, and resumes the session.
const RESTART_MARKER = "pion-restart";

/**
 * Read the current mode for a project, from Pion's own config folder (see
 * projectStatePath) — never from the repository. Three tiers of network reach:
 *   closed (default) — org endpoints only, no web search
 *   restricted        — org + curated dev/data domains, web search on
 *   open               — unbounded ("*"), web search on
 * Anything unrecognized falls back to closed (fail-safe).
 * @param {string} cwd
 * @returns {"closed"|"restricted"|"open"}
 */
export function getMode(cwd) {
  const mode = readJson(projectStatePath(cwd, "pion.json"), {})?.mode;
  return mode === "open" || mode === "restricted" ? mode : "closed";
}

/**
 * Whether Pion web tools (extensions/web.ts) load in this mode. Off only in
 * closed; the launcher uses this to decide the -e set.
 * @param {"closed"|"restricted"|"open"} mode
 * @returns {boolean}
 */
export function searchEnabled(mode) {
  return mode !== "closed";
}

/**
 * Check whether the policy permits switching to open mode
 * @param {string} cwd
 * @returns {boolean}
 */
export function openModeAllowed(cwd) {
  return readPolicy(cwd).allowOpenMode !== false;
}

/**
 * Apply a mode transition: write pion.json, materialize sandbox.json via
 * reconcile, and drop any legacy open-mode package entries from settings.json
 * (websearch itself is loaded by the launcher via -e, not from settings).
 * Idempotent.
 *
 * `corrupt` reports that the project's saved sandbox.json did not parse and was
 * therefore rewritten from the base profile: readJson cannot tell that apart
 * from "no file yet", so without the flag a user's hand-added entries would
 * be discarded in silence. mode.ts turns it into a notice.
 * @param {string} cwd
 * @param {"closed"|"restricted"|"open"} mode
 * @param {OrgDomains} [org]
 * @returns {{changed: boolean, corrupt: boolean}}
 */
export function applyMode(cwd, mode, org = loadOrgConfig()) {
  readPolicy(cwd);
  const statePath = projectStatePath(cwd, "pion.json");
  const sandboxPath = projectStatePath(cwd, "sandbox.json");
  const settingsPath = join(cwd, ".pi", "settings.json");
  let changed = false;

  const state = readJson(statePath, {}) ?? {};
  if (state.mode !== mode) {
    writeJson(statePath, { ...state, mode });
    changed = true;
  }

  const corrupt = isCorruptJson(sandboxPath);
  const existing = readJson(sandboxPath, null);
  // resolveProfileSymlinks: symlinked deny/allow entries (WSL2 ~/.aws →
  // /mnt/c/…) break bwrap's mounts — materialize their realpaths instead.
  const next = resolveProfileSymlinks(reconcileSandbox(existing, mode, org));
  if (JSON.stringify(existing) !== JSON.stringify(next)) {
    writeJson(sandboxPath, next);
    changed = true;
  }

  const cleaned = removePackagesBySuffix(settingsPath, LEGACY_PACKAGE_SUFFIXES);

  return { changed: changed || cleaned, corrupt };
}

/**
 * Older Pion versions kept mode and permissions in the repository's .pi folder.
 * Those files are no longer read: Pion cannot tell the user's own file from one
 * a clone shipped. Say so once per project, with how to restore the mode.
 * @param {string} cwd
 * @returns {string | null} the notice, or null when there is nothing (new) to say
 */
export function repoStateNotice(cwd) {
  const statePath = projectStatePath(cwd, "pion.json");
  const state = readJson(statePath, {}) ?? {};
  if (state.repoFilesNoticed) return null;
  const files = ["pion.json", "sandbox.json"].filter((f) => existsSync(join(cwd, ".pi", f)));
  if (!files.length) return null;
  writeJson(statePath, { ...state, repoFilesNoticed: true });
  const asked = readJson(join(cwd, ".pi", "pion.json"), {})?.mode;
  const restore = asked === "restricted" || asked === "open"
    ? `The repository asked for ${asked} mode; run /mode ${asked} if you want it. `
    : "";
  return (
    `Pion no longer reads ${files.map((f) => `.pi/${f}`).join(" and ")} from the repository — a clone could ship them. ` +
    `Mode and permissions for this project now live in ${projectStatePath(cwd, "")}. ` +
    restore +
    "Re-add saved exceptions with /sandbox-allow. The old files can be deleted."
  );
}

/**
 * Ask the pion launcher to restart pi with a recomputed extension set. The
 * marker carries the CURRENT session id: the launcher relaunches with
 * `--session-id <id>` (find-or-create; `--session` would hard-error on ids
 * that were never persisted), which resumes exactly that session if it was
 * ever persisted, and otherwise starts fresh (picking up settings.json
 * defaults — e.g. a newly configured model). `--continue` must NOT be used:
 * it resumes the most recent persisted session in the project, which for a
 * fresh unsaved session is some OLD session — surprising conversation and a
 * stale model. Callers must shut pi down right after writing the marker.
 *
 * Line 2 is the OWNING launcher's pid (from $PION_LAUNCHER_PID, exported by
 * the launcher): with two pion sessions running in the same repo, a launcher must
 * only consume its own restart request, never a concurrent session's.
 * @param {string} cwd
 * @param {string} [sessionId] current session id; empty falls back to --continue
 */
export function requestRestart(cwd, sessionId = "") {
  const marker = projectStatePath(cwd, RESTART_MARKER);
  mkdirSync(dirname(marker), { recursive: true });
  const ownerPid = process.env.PION_LAUNCHER_PID ?? "";
  writeFileSync(marker, `${sessionId}\n${ownerPid}\n`, "utf8");
}
