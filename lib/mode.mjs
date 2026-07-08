import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadOrgConfig, reconcileSandbox } from "./profiles.mjs";
import { readJson, removePackagesBySuffix, writeJson } from "./settings.mjs";

/**
 * @typedef {import('./profiles.mjs').OrgDomains} OrgDomains
 */

// Open-mode packages load via launcher `-e` flags now (bin/pion recomputes
// the set on every (re)start). Older Pion versions instead wrote package
// entries into the project settings — remove any that remain so neither pion
// nor plain pi ever loads them from a stale file.
const LEGACY_PACKAGE_SUFFIXES = ["/pi-native-search", "/pi-mem"];

// Marker file the launcher watches for: when present after pi exits, bin/pion
// deletes it, recomputes the -e extension set, and relaunches with --continue.
const RESTART_MARKER = "pion-restart";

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
 * Apply a mode transition: write pion.json, materialize sandbox.json via
 * reconcile, and drop any legacy open-mode package entries from settings.json
 * (websearch itself is loaded by the launcher via -e, not from settings).
 * Idempotent.
 * @param {string} cwd
 * @param {"open"|"restricted"} mode
 * @param {OrgDomains} [org]
 * @returns {{changed: boolean}}
 */
export function applyMode(cwd, mode, org = loadOrgConfig()) {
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

  const cleaned = removePackagesBySuffix(settingsPath, LEGACY_PACKAGE_SUFFIXES);

  return { changed: changed || cleaned };
}

/**
 * Ask the pion launcher to restart pi with a recomputed extension set. The
 * launcher deletes the marker and relaunches with --continue, resuming the
 * session. Callers must shut pi down right after writing it.
 * @param {string} cwd
 */
export function requestRestart(cwd) {
  const piDir = join(cwd, ".pi");
  mkdirSync(piDir, { recursive: true });
  writeFileSync(join(piDir, RESTART_MARKER), new Date().toISOString() + "\n", "utf8");
}
