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
 * and load/unload the open-mode packages in settings.json. Open-mode packages
 * (websearch, memory) are present only in open mode; restricted mode removes
 * them entirely — the "not loaded" enforcement. Idempotent.
 * @param {string} cwd
 * @param {"open"|"restricted"} mode
 * @param {string[]} openModePackages
 * @param {OrgDomains} [org]
 * @returns {{changed: boolean}}
 */
export function applyMode(cwd, mode, openModePackages, org = loadOrgConfig()) {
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

  for (const pkg of openModePackages) {
    const pkgChanged = mode === "open"
      ? addPackage(settingsPath, pkg)
      : removePackage(settingsPath, pkg);
    changed = changed || pkgChanged;
  }

  return { changed };
}
