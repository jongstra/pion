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
  "~/.git-credentials", "~/.config/gh",
  ".env", ".env.*",
];
// "." is needed by pi-sandbox's tool layer (no-prompt list for project reads).
// OS-level consequence on macOS: the cwd re-allow overrides the .env denyRead
// (Seatbelt allowWithinDeny precedence) — bash reads of cwd/.env succeed.
// Tool-level secret reads are hard-blocked by extensions/guard.ts instead.
// ~/.config deliberately NOT in allowRead: it would re-allow ~/.config/gcloud
// over its denyRead at the OS layer (Seatbelt allowWithinDeny precedence).
// Tool-layer reads under ~/.config prompt instead — grantable per session/project.
//
// The AGENT reads the package dir at use time: bundled skills are
// progressive-disclosure files (e.g. skills/context-docs/SKILL.md), and the
// vendored context CLI under node_modules/.bin runs offline doc queries from
// sandboxed bash. PKG_ROOT is the installed runtime (~/.pion/dist), or a
// checkout under $PION_DIR — outside whatever project pi runs in, and public
// code either way. The absolute machine-local path is fine: profiles are
// materialized per machine, never committed. ~/.context (the doc store) is
// readable but deliberately NOT writable: a writable doc store would let
// agent-produced content poison what future sessions read as trusted docs.
const ALLOW_READ = [
  ".", "~/.pi", "~/.context", "~/.cache", "~/.local", "~/Library",
  PKG_ROOT,
];
const ALLOW_WRITE = [".", "/tmp", "/private/tmp", "~/.cache"];
const DENY_WRITE = [
  ".env", ".env.*", "*.pem", "*.key", "*.p12", "*id_rsa*", "*id_ed25519*",
  ".pi/sandbox.json", ".pi/settings.json", ".pi/pion.json", ".pi/policy.json",
  ".pi/pion-restart",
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
