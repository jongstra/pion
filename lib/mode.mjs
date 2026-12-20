import { existsSync } from "node:fs";
import { join } from "node:path";
import { projectStatePath } from "./paths.mjs";
import { loadOrgConfig, reconcileSandbox, resolveProfileSymlinks } from "./profiles.mjs";
import { readJson, readJsonChecked, readPolicy, writeJson } from "./settings.mjs";

/**
 * @typedef {import('./profiles.mjs').OrgDomains} OrgDomains
 */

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
 * @param {{allowOpenMode?: boolean}} [policy]
 * @returns {boolean}
 */
export function openModeAllowed(cwd, policy = readPolicy(cwd)) {
  return policy.allowOpenMode !== false;
}

/**
 * The mode in force: what decides anything, never the saved one alone
 * (test/pin-invariants). A saved "open" that a policy file forbids counts as
 * restricted, not closed: that keeps web search and the vetted domains, which
 * the policy did not object to.
 * @param {string} cwd
 * @param {{allowOpenMode?: boolean}} [policy] the policy already read for this decision
 * @returns {"closed"|"restricted"|"open"}
 */
export function effectiveMode(cwd, policy) {
  const mode = getMode(cwd);
  return mode === "open" && !openModeAllowed(cwd, policy) ? "restricted" : mode;
}

/**
 * Bring a saved profile up to what a mode requires: the mode's own entries, the
 * denies Pion ships and what the user added (reconcileSandbox), written only
 * when something changes. For a project's profile (applyMode) and for the
 * global one (the launcher) alike.
 *
 * `corrupt`: the file was there and did not parse, so it was rebuilt from the
 * base profile and what the user had added by hand is gone. The caller says so.
 * @param {string} path
 * @param {"closed"|"restricted"|"open"} mode
 * @param {OrgDomains} [org]
 * @returns {{changed: boolean, corrupt: boolean}}
 */
export function materializeProfile(path, mode, org = loadOrgConfig()) {
  const { value: existing, corrupt } = readJsonChecked(path);
  // resolveProfileSymlinks: symlinked deny/allow entries (WSL2 ~/.aws →
  // /mnt/c/…) break bwrap's mounts — materialize their realpaths instead.
  const next = resolveProfileSymlinks(reconcileSandbox(existing, mode, org));
  const changed = JSON.stringify(existing) !== JSON.stringify(next);
  if (changed) writeJson(path, next);
  return { changed, corrupt };
}

/**
 * Apply a mode transition: write pion.json and materialize sandbox.json via
 * reconcile, both in Pion's own config folder. Nothing is written inside the
 * repository, its .pi folder included. Idempotent.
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
  let changed = false;

  const state = readJson(statePath, {}) ?? {};
  if (state.mode !== mode) {
    writeJson(statePath, { ...state, mode });
    changed = true;
  }

  const profile = materializeProfile(sandboxPath, mode, org);
  return { changed: changed || profile.changed, corrupt: profile.corrupt };
}

/**
 * Older Pion versions kept mode and permissions in the repository's .pi folder.
 * Those files are no longer read: Pion cannot tell the user's own file from one
 * a clone shipped. Say so once per project without consulting either file.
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
  return (
    `Pion ignores ${files.map((f) => `.pi/${f}`).join(" and ")} because a clone could supply these files. ` +
    `Mode and permissions for this project now live in ${projectStatePath(cwd, "")}. ` +
    "Use /mode <mode> to choose a mode and /allow <target> to add an exception. You can delete the old files."
  );
}
