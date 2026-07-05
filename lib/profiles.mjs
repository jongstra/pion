import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * @typedef {{enabled: boolean, network: {allowedDomains: string[], deniedDomains: string[]}, filesystem: {denyRead: string[], allowRead: string[], allowWrite: string[], denyWrite: string[]}}} SandboxConfig
 * @typedef {{restrictedDomains: string[], openModeExtraDomains: string[]}} OrgDomains
 */

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export function loadOrgConfig() {
  return JSON.parse(readFileSync(join(PKG_ROOT, "org-config.json"), "utf8"));
}

// Authored from scratch per handoff D4 — do NOT copy upstream example sandbox.json.
const DENY_READ = [
  "~/.ssh", "~/.aws", "~/.gnupg", "~/.kube", "~/.docker", "~/.config/gcloud",
  ".env", ".env.*",
];
// NOTE: "." (project root) is intentionally omitted from ALLOW_READ. On macOS Seatbelt
// last-match-wins, so adding "." here would re-allow the entire repo dir after the per-file
// denyRead denials (e.g. ".env"), defeating them. Project files are readable by the
// default (allow file-read*) because the project dir is never inside a denied region.
const ALLOW_READ = ["~/.pi", "~/.context", "~/.cache", "~/.config", "~/.local", "~/Library"];
const ALLOW_WRITE = [".", "/tmp", "/private/tmp", "~/.cache"];
const DENY_WRITE = [
  ".env", ".env.*", "*.pem", "*.key", "*.p12", "*id_rsa*", "*id_ed25519*",
  ".pi/sandbox.json", ".pi/settings.json", ".pi/pion.json", ".pi/policy.json",
  "~/.pi/agent/sandbox.json", "~/.pi/agent/settings.json",
];

/**
 * @param {string[]} arr
 * @returns {string[]}
 */
const uniq = (arr) => [...new Set(arr)];

/**
 * @param {string[]} a
 * @param {string[]} b
 * @returns {string[]}
 */
const minus = (a, b) => a.filter((x) => !b.includes(x));

/**
 * @param {"open"|"restricted"} mode
 * @param {OrgDomains} [org]
 * @returns {SandboxConfig}
 */
export function baseProfile(mode, org = loadOrgConfig()) {
  const allowedDomains = mode === "open"
    ? [...org.restrictedDomains, ...org.openModeExtraDomains]
    : [...org.restrictedDomains];
  return {
    enabled: true,
    network: { allowedDomains, deniedDomains: [] },
    filesystem: {
      denyRead: [...DENY_READ],
      allowRead: [...ALLOW_READ],
      allowWrite: [...ALLOW_WRITE],
      denyWrite: [...DENY_WRITE],
    },
  };
}

/**
 * @param {SandboxConfig|null} existing
 * @param {"open"|"restricted"} mode
 * @param {OrgDomains} [org]
 * @returns {SandboxConfig}
 */
export function reconcileSandbox(existing, mode, org = loadOrgConfig()) {
  const base = baseProfile(mode, org);
  const modeManagedDomains = baseProfile("open", org).network.allowedDomains;
  const net = /** @type {{allowedDomains: string[], deniedDomains: string[]}} */ (existing?.network ?? {});
  const fs = /** @type {{denyRead: string[], allowRead: string[], allowWrite: string[], denyWrite: string[]}} */ (existing?.filesystem ?? {});
  const domainExtras = minus(net.allowedDomains ?? [], modeManagedDomains);
  return {
    enabled: true,
    network: {
      allowedDomains: uniq([...base.network.allowedDomains, ...domainExtras]),
      deniedDomains: uniq(net.deniedDomains ?? []),
    },
    filesystem: {
      denyRead: uniq([...base.filesystem.denyRead, ...(fs.denyRead ?? [])]),
      allowRead: uniq([...base.filesystem.allowRead, ...(fs.allowRead ?? [])]),
      allowWrite: uniq([...base.filesystem.allowWrite, ...(fs.allowWrite ?? [])]),
      denyWrite: uniq([...base.filesystem.denyWrite, ...(fs.denyWrite ?? [])]),
    },
  };
}
