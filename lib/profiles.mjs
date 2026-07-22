import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * @typedef {{enabled: boolean, network: {allowedDomains: string[], deniedDomains: string[]}, filesystem: {denyRead: string[], allowRead: string[], allowWrite: string[], denyWrite: string[]}}} SandboxConfig
 * @typedef {{restrictedDomains: string[], openModeExtraDomains: string[], retractedDomains?: string[]}} OrgDomains
 */

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export function loadOrgConfig() {
  return JSON.parse(readFileSync(join(PKG_ROOT, "org-config.json"), "utf8"));
}

// Authored from scratch per handoff D4 — do NOT copy upstream example sandbox.json.
const DENY_READ = [
  "~/.ssh", "~/.aws", "~/.gnupg", "~/.kube", "~/.docker", "~/.config/gcloud",
  "~/.git-credentials", "~/.config/gh",
  // Pure credential files for package registries (publish tokens = exfil
  // currency once a registry is allowlisted). ~/.npmrc is deliberately NOT
  // here: npm must read it for registry/mirror config — it is tool-layer
  // gated (SECRET_PATTERNS) instead. Keep org npm config in /etc/npmrc or
  // per-project .npmrc; don't keep publish tokens logged in on pion machines.
  "~/.netrc", "~/.pypirc",
  // Pion's config home: the OS layer is DEFAULT-ALLOW for reads (Seatbelt
  // emits `(allow file-read*)` first), so without this entry sandboxed bash
  // could read auth.json (the org API key) and session transcripts. Only pi's
  // unsandboxed host process needs them. Deliberately NOT the whole ~/.pion:
  // the runtime at ~/.pion/dist must stay readable (PKG_ROOT in ALLOW_READ),
  // and re-allow-within-deny precedence differs per OS — don't rely on it.
  // (A custom $PION_AGENT_DIR is not covered; keep it under ~/.pion/agent.)
  "~/.pion/agent",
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
 * Network domains per mode:
 *   closed     — org endpoints only (the locked-down baseline)
 *   restricted — org + the curated openModeExtraDomains set
 *   open        — everything: the curated set plus "*" (pi-sandbox honors the
 *                 wildcard at the enforcement layer, so this is unbounded egress)
 * Unknown/absent modes fall back to closed (fail-safe).
 * @param {"closed"|"restricted"|"open"} mode
 * @param {OrgDomains} [org]
 * @returns {SandboxConfig}
 */
export function baseProfile(mode, org = loadOrgConfig()) {
  const retracted = org.retractedDomains ?? [];
  const curated = [...org.restrictedDomains, ...org.openModeExtraDomains];
  const byMode =
    mode === "open" ? [...curated, "*"] : mode === "restricted" ? curated : [...org.restrictedDomains];
  const allowedDomains = uniq(byMode).filter((d) => !retracted.includes(d));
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
 * bwrap (≤0.11 at least) cannot mount over a path whose final component is a
 * symlink: `--tmpfs`/`--ro-bind` on it die with "Can't mount tmpfs on
 * /newroot/…: No such file or directory", which kills EVERY sandboxed bash
 * command. Common on WSL2, where dotdirs like ~/.aws are symlinked into
 * /mnt/c to share credentials with Windows. Mounting on the symlink's
 * REALPATH works (verified empirically) and masks reads through the symlink
 * too — both names reach the same inode — so: rewrite each concrete
 * home-anchored/absolute entry in a materialized profile to its realpath.
 * Globs and project-relative entries (".", ".env", ".pi/…") pass through —
 * they are resolved per-project by pi-sandbox, not here. Non-existent paths
 * pass through (sandbox-runtime skips them itself). Linux-only: Seatbelt has
 * no such failure mode, and macOS profiles shouldn't churn.
 *
 * Tool-layer note: guard.mjs SECRET_PATTERNS matching is lexical on the
 * as-typed path, so `~/.aws` stays guarded there regardless; this rewrite
 * only changes what the OS layer mounts.
 * @param {SandboxConfig} config
 * @param {{realpath?: (p: string) => string, home?: string, platform?: string}} [opts]  injectable for tests
 * @returns {SandboxConfig}
 */
export function resolveProfileSymlinks(config, opts = {}) {
  const platform = opts.platform ?? process.platform;
  if (platform !== "linux") return config;
  const realpath = opts.realpath ?? realpathSync;
  const home = opts.home ?? homedir();
  /** @param {string} p @returns {string} */
  const resolveEntry = (p) => {
    if (p.includes("*")) return p; // glob — matched lexically downstream
    if (!p.startsWith("~/") && !p.startsWith("/")) return p; // project-relative
    const abs = p.startsWith("~/") ? join(home, p.slice(2)) : p;
    try {
      const real = realpath(abs);
      return real === abs ? p : real; // keep the ~ form when nothing resolved
    } catch {
      return p; // missing path — sandbox-runtime skips it anyway
    }
  };
  const fs = config.filesystem;
  return {
    ...config,
    filesystem: {
      denyRead: uniq(fs.denyRead.map(resolveEntry)),
      allowRead: uniq(fs.allowRead.map(resolveEntry)),
      allowWrite: uniq(fs.allowWrite.map(resolveEntry)),
      denyWrite: uniq(fs.denyWrite.map(resolveEntry)),
    },
  };
}

/**
 * Domains a user "allow for all projects" grant stranded in a profile pion
 * never reads (pi-sandbox 0.4.3 hardcodes ~/.pi/agent/sandbox.json as its
 * write target — see README known gaps), minus the ones pion can already
 * reach. Pure/read-only: the launcher uses it to tell the user which grants
 * silently didn't stick, without ever touching ~/.pi.
 * @param {{network?: {allowedDomains?: string[]}}|null|undefined} strayProfile  raw on-disk JSON, possibly malformed
 * @param {string[]} knownDomains  domains pion can already reach (open base + current profile)
 * @returns {string[]}
 */
export function strandedDomains(strayProfile, knownDomains) {
  const stray = strayProfile?.network?.allowedDomains ?? [];
  const known = new Set(knownDomains);
  return [...new Set(stray)].filter((d) => !known.has(d));
}

/**
 * @param {SandboxConfig|null} existing
 * @param {"closed"|"restricted"|"open"} mode
 * @param {OrgDomains} [org]
 * @returns {SandboxConfig}
 */
export function reconcileSandbox(existing, mode, org = loadOrgConfig()) {
  const base = baseProfile(mode, org);
  const modeManagedDomains = baseProfile("open", org).network.allowedDomains;
  const net = /** @type {{allowedDomains: string[], deniedDomains: string[]}} */ (existing?.network ?? {});
  const fs = /** @type {{denyRead: string[], allowRead: string[], allowWrite: string[], denyWrite: string[]}} */ (existing?.filesystem ?? {});
  const domainExtras = minus(net.allowedDomains ?? [], modeManagedDomains);
  // The merge is monotonic, so a domain the org merely DELETES from its lists
  // is indistinguishable from a user grant and survives. Retraction is
  // explicit: org-config.json's retractedDomains kills a domain everywhere,
  // even when a user granted it by hand.
  const retracted = org.retractedDomains ?? [];
  return {
    enabled: true,
    network: {
      allowedDomains: uniq([...base.network.allowedDomains, ...domainExtras]).filter(
        (d) => !retracted.includes(d),
      ),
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
