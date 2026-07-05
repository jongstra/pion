import { join } from "node:path";
import { loadOrgConfig, reconcileSandbox } from "./profiles.mjs";
import { addPackage, readJson, removePackage, writeJson } from "./settings.mjs";

/**
 * @typedef {import('./profiles.mjs').OrgDomains} OrgDomains
 */

/**
 * Read the current mode for a repo, defaulting to restricted
 * @param {string} cwd
 * @returns {"open"|"restricted"}
 */
export function getMode(cwd) {
  return readJson(join(cwd, ".pi", "pion.json"), {}).mode === "open" ? "open" : "restricted";
}

/**
 * Check whether the policy permits switching to open mode
 * @param {string} cwd
 * @returns {boolean}
 */
export function openModeAllowed(cwd) {
  return readJson(join(cwd, ".pi", "policy.json"), {}).allowOpenMode !== false;
}

/**
 * Apply a mode transition: write pion.json, materialize sandbox.json via reconcile,
 * and add/remove the search package in settings.json. Idempotent.
 * @param {string} cwd
 * @param {"open"|"restricted"} mode
 * @param {string} searchPkgPath
 * @param {OrgDomains} [org]
 * @returns {{changed: boolean}}
 */
export function applyMode(cwd, mode, searchPkgPath, org = loadOrgConfig()) {
  const piDir = join(cwd, ".pi");
  const statePath = join(piDir, "pion.json");
  const sandboxPath = join(piDir, "sandbox.json");
  const settingsPath = join(piDir, "settings.json");
  let changed = false;

  const state = readJson(statePath, {});
  if (state.mode !== mode) {
    writeJson(statePath, { ...state, mode });
    changed = true;
  }

  const existing = readJson(sandboxPath, null);
  const next = reconcileSandbox(existing, mode, org);
  if (JSON.stringify(existing) !== JSON.stringify(next)) {
    writeJson(sandboxPath, next);
    changed = true;
  }

  const pkgChanged = mode === "open"
    ? addPackage(settingsPath, searchPkgPath)
    : removePackage(settingsPath, searchPkgPath);

  return { changed: changed || pkgChanged };
}
