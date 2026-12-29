import { withProfileLock } from './profile-lock.mjs';
import { ceiling } from './live-network.mjs';
import { existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { sensitiveSession, sessionRestrictions } from "./session-options.mjs";
import { projectStatePath, readSettingsFile } from "./paths.mjs";
import { loadOrgConfig, reconcileSandbox, resolveProfileSymlinks } from "./profiles.mjs";
import { readJson, readJsonChecked, readPolicy, writeJson, writeText } from "./settings.mjs";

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
  return preferences(cwd).mode;
}

/** @typedef {'closed'|'restricted'|'open'} Mode
 * @typedef {{mode: Mode, dailyMode: 'open'|'restricted', gitAuth: 'ask'|'off'}} Access */
/** @param {string} cwd @returns {Access} */
export function preferences(cwd) {
  return savedAccess(readJson(projectStatePath(cwd, "pion.json"), {}));
}

/** @param {any} saved @returns {Access} */
function savedAccess(saved) {
  return {
    mode: saved?.mode === 'open' || saved?.mode === 'restricted' ? saved.mode : 'closed',
    dailyMode: saved?.dailyMode === 'restricted' ? 'restricted' : 'open',
    gitAuth: saved?.gitAuth === 'ask' ? 'ask' : 'off',
  };
}

/** Web tools offered by the mode before the user's tool selection.
 * @param {"closed"|"restricted"|"open"} mode */
export function webToolsForMode(mode) {
  return mode === "open" ? ["web_search", "web_fetch"] : mode === "restricted" ? ["web_search"] : [];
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
 * @param {{allowOpenMode?: boolean, allowGitRemote?: boolean}} [policy] the policy already read for this decision
 * @returns {"closed"|"restricted"|"open"}
 */
export function effectiveMode(cwd, policy) {
  return effectiveAccess(cwd, policy).mode;
}

/** A launch preset can narrow any project but only widen the one named at
 * startup. A resumed Sensitive chat can only narrow. Check policy last.
 * @param {string} cwd @param {{allowOpenMode?: boolean, allowGitRemote?: boolean}} [policy]
 * @returns {Access & {sensitive:boolean, daily:boolean, gitAllowed:boolean}} */
export function effectiveAccess(cwd, policy = readPolicy(cwd)) {
  const saved = preferences(cwd);
  const sensitive = sensitiveSession();
  const daily = !sensitive && process.env.PION_DAILY_PROJECT === cwd;
  const requested = sensitive ? 'closed' : daily ? saved.dailyMode : saved.mode;
  const prior = ceiling(cwd);
  const mode = prior?.mode === 'closed' ? 'closed'
    : requested === 'open' && (prior?.mode === 'restricted' || !openModeAllowed(cwd, policy)) ? 'restricted' : requested;
  const gitAllowed = policy.allowGitRemote !== false && !sessionRestrictions().review;
  const ask = daily ? process.env.PION_DAILY_GIT_OFF !== '1' : saved.gitAuth === 'ask';
  const gitAuth = mode !== 'closed' && gitAllowed && ask && prior?.gitAuth !== 'off' ? 'ask' : 'off';
  return { mode, gitAuth, dailyMode: saved.dailyMode, sensitive, daily, gitAllowed };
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
  return withProfileLock(path, () => {
    const { value: existing, corrupt } = readJsonChecked(path);
    // resolveProfileSymlinks: symlinked deny/allow entries (WSL2 ~/.aws →
    // /mnt/c/…) break bwrap's mounts — materialize their realpaths instead.
    const next = resolveProfileSymlinks(reconcileSandbox(existing, mode, org));
    const changed = JSON.stringify(existing) !== JSON.stringify(next);
    if (changed) writeJson(path, next);
    return { changed, corrupt };
  });
}

/** Preserve hand edits and formatting when a later chat write fails.
 * Only call the returned function if we replaced the file under the lock.
 * @param {string} path */
function restorePoint(path) {
  const contents = existsSync(path) ? readSettingsFile(path) : undefined;
  return () => contents === undefined ? unlinkSync(path) : writeText(path, contents);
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
 * @param {Mode | undefined} mode Use undefined at startup to reconcile the latest saved preference.
 * @param {OrgDomains} [org]
 * @param {{gitAuth?: Access['gitAuth'], dailyMode?: Access['dailyMode'], expected?: Access, saveChat?: () => void}} [options]
 * @returns {{changed: boolean, corrupt: boolean}}
 */
export function applyMode(cwd, mode, org = loadOrgConfig(), options = {}) {
  const statePath = projectStatePath(cwd, "pion.json");
  const sandboxPath = projectStatePath(cwd, "sandbox.json");
  return withProfileLock(statePath, () => {
    const policy = readPolicy(cwd);
    const state = readJson(statePath, {}) ?? {};
    const saved = savedAccess(state);
    if (options.expected && JSON.stringify(saved) !== JSON.stringify(options.expected))
      throw new Error('Pion: saved permissions changed. Check /mode and try again.');
    mode ??= saved.mode === 'open' && !openModeAllowed(cwd, policy) ? 'restricted' : saved.mode;
    const gitAuth = mode === 'closed' ? 'off' : options.gitAuth ?? (state.mode === 'closed' ? 'off' : state.gitAuth);
    const dailyMode = options.dailyMode ?? state.dailyMode;
    // The preference controls the next launch. Prepare the profile first,
    // and only clear a chat's protection after both project writes succeed.
    const restoreState = options.saveChat && restorePoint(statePath);
    const restoreProfile = options.saveChat && restorePoint(sandboxPath);
    const profile = materializeProfile(sandboxPath, mode, org);
    let changed = false;
    try {
      if (state.mode !== mode || gitAuth !== state.gitAuth || dailyMode !== state.dailyMode) {
        writeJson(statePath, { ...state, mode, gitAuth, dailyMode });
        changed = true;
      }
      options.saveChat?.();
    } catch (cause) {
      // Roll back before releasing the project lock. Another launch must
      // not inherit wider access from a failed transcript append.
      if (changed) restoreState?.();
      if (profile.changed) {
        if (restoreProfile) restoreProfile();
        else materializeProfile(sandboxPath, saved.mode, org);
      }
      throw new Error('Pion could not save the mode change. Check write access to the project settings and chat file.', { cause });
    }
    return { changed: changed || profile.changed, corrupt: profile.corrupt };
  });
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
  const files = ["pion.json", "sandbox.json"].filter((f) => existsSync(join(cwd, ".pi", f)));
  if (!files.length) return null;
  return withProfileLock(statePath, () => {
    const state = readJson(statePath, {}) ?? {};
    if (state.repoFilesNoticed) return null;
    writeJson(statePath, { ...state, repoFilesNoticed: true });
    return (
      `Pion ignores ${files.map((f) => `.pi/${f}`).join(" and ")} because a clone could supply these files. ` +
      `Mode and permissions for this project now live in ${projectStatePath(cwd, "")}. ` +
      "Use /mode <mode> to choose a mode and /allow <target> to add an exception. You can delete the old files."
    );
  });
}
