import { agentDirectory } from "./paths.mjs";
import { canonicalRule } from "./address.mjs";
import { CREDENTIAL_PATHS, DENIED_PATTERNS, KEY_FILE_NAMES } from "./guard.mjs";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * @typedef {{enabled: boolean, network: {allowedDomains: string[], deniedDomains: string[], sshProxy: boolean, allowUnauthenticatedSocksProxy: boolean, allowLocalBinding?: boolean}, filesystem: {denyRead: string[], allowRead: string[], allowWrite: string[], denyWrite: string[]}}} SandboxConfig
 * @typedef {{restrictedDomains: string[], openModeExtraDomains: string[], retractedDomains?: string[]}} OrgDomains
 */

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export function loadOrgConfig() {
  return JSON.parse(readFileSync(join(PKG_ROOT, "org-config.json"), "utf8"));
}

// The OS layer is DEFAULT-ALLOW for reads, so every credential store must be
// named: these are guard.mjs's DENIED_PATTERNS. The ask-first files (~/.npmrc,
// Maven and Gradle settings, key files) are deliberately absent, because
// builds must read them. Deliberately ~/.pion/agent and not the whole ~/.pion:
// the runtime at ~/.pion/dist must stay readable. The active custom config
// directory is added dynamically by baseProfile.
const DENY_READ = DENIED_PATTERNS;
// These are tool-layer no-prompt read grants. OS reads are already default-allow;
// buildRuntimeConfig does not turn these into exceptions to read denials.
// Tool-level secrets are independently prompted/blocked by extensions/guard.ts.
// ~/.config is not broadly granted: ordinary reads there prompt per path.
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
  ".", "~/.context", "~/.cache", "~/.local", "~/Library/Caches",
  PKG_ROOT,
];
// Files and folders that run code the next time the user opens a shell, logs
// in or types a command. They only become reachable after a home write grant.
// Shell start files are not here: they are closed for reading as well
// (CREDENTIAL_PATHS), and what may not be read may not be written.
const HOME_STARTUP = [
  "~/Library/LaunchAgents", "~/.config/systemd/user", "~/.config/autostart",
  "~/.local/bin",
  // Package-manager settings decide where the next install fetches its code.
  "~/.npmrc", "~/.config/pip/pip.conf", "~/.pip/pip.conf", "~/.yarnrc.yml", "~/.condarc",
  "~/.bunfig.toml", "~/.config/.bunfig.toml", "~/.m2/settings.xml", "~/.gradle/gradle.properties",
];
// Read roots earlier versions shipped and no longer do. A saved profile still
// lists them, where they look exactly like a user grant, so name them to drop.
const RETIRED_ALLOW_READ = ["~/.pi", "~/Library"];
/** The temp folders, by both their names on macOS. Named here only (test/pin-invariants). */
export const TEMP_FOLDERS = ["/tmp", "/private/tmp"];
// The project and the temp folders. Not ~/.cache: files there run later,
// outside the sandbox (a prompt file the shell sources, hook environments,
// cached packages). One cache folder at a time is the user's grant.
const ALLOW_WRITE = [".", ...TEMP_FOLDERS];
// A write root earlier versions shipped. In a saved profile it looks exactly
// like a user grant, so name it to drop. A real grant survives: it is saved
// as an absolute path, never in this `~` form.
const RETIRED_ALLOW_WRITE = ["~/.cache"];
const DENY_WRITE = [
  ".env", ".env.*", ...KEY_FILE_NAMES,
  // Protect the whole policy/extension directory, including files created later.
  ".pi",
  // Actual user configuration is protected even when the working directory is HOME.
  // Same-named files in a project are ordinary editable development files.
  "~/.gitconfig", "~/.config/git/config", "~/.ripgreprc", "~/.mcp.json",
  ...HOME_STARTUP,
  // A read denial does not stop writes on macOS: with a home write grant,
  // `>> ~/.ssh/authorized_keys` would otherwise succeed.
  ...CREDENTIAL_PATHS,
];

// Two runtime conveniences that Pion turns off in
// every mode and does not let a profile on disk turn them back on.
//   sshProxy: installs an `ssh()` shell function inside sandboxed bash that
//     tunnels SSH through the sandbox SOCKS proxy (macOS). Pion assessed
//     agent-driven SSH and declined it: an SSH key is an account-wide push
//     identity, and open mode is the highest prompt-injection exposure.
//   allowUnauthenticatedSocksProxy: removes auth from that proxy so the
//     built-in macOS `nc` can use it — which also lets ANY other local
//     process borrow the sandbox's allowlisted egress for as long as a
//     session is running. Egress control is the one thing Pion enforces at
//     this layer; renting it out by default is not acceptable here.
// Revisit on every sandbox-runtime pin bump: new knobs default to upstream's
// preference, not Pion's.
const NETWORK_OFF_BY_POLICY = { sshProxy: false, allowUnauthenticatedSocksProxy: false };

/**
 * @param {string[]} arr
 * @returns {string[]}
 */
const uniq = (arr) => [...new Set(arr)];

/** A retraction holds for every spelling of the domain: capitals, a dot at
 * the end, Unicode or punycode.
 * @param {string} domain @param {string[]} retracted */
const isRetracted = (domain, retracted) => retracted.some((r) => canonicalRule(r) === canonicalRule(domain));

/** Domain rules in the one form the proxy and the web tools compare: a rule
 * written by hand as `Bücher.example.` would otherwise match nothing there.
 * @param {string[]} rules */
const canonicalRules = (rules) => uniq(rules.map(canonicalRule));

/**
 * Every list in a profile or org config is hand-editable — the README tells
 * users to add domains to ~/.pion/agent/sandbox.json by hand, and reconcile
 * is the FIRST thing the launcher runs. So a typo there must degrade, never
 * throw and never corrupt: `"github.com"` where `["github.com"]` belongs
 * used to abort the launcher outright, and `"~/.ssh"` in a filesystem list
 * used to spread into the entries "/", ".", "s", "h" — which the monotonic
 * merge then wrote back to disk permanently. Drop what isn't a string list;
 * the mode's own base entries survive, but malformed custom denies cannot
 * be preserved.
 * @param {unknown} v
 * @returns {string[]}
 */
export const stringArray = (v) =>
  Array.isArray(v) ? v.filter((e) => /** @type {unknown} */ (typeof e) === "string") : [];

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
 *   open        — everything: the curated set plus "*" (the runtime honors the
 *                 wildcard at the enforcement layer, so this is unbounded egress)
 * Unknown/absent modes fall back to closed (fail-safe).
 * The org config is a shipped file, but a bad one must degrade to a narrower
 * profile rather than abort every launch — so its lists are coerced too.
 * @param {"closed"|"restricted"|"open"} mode
 * @param {OrgDomains|unknown} [org]
 * @returns {SandboxConfig}
 */
export function baseProfile(mode, org = loadOrgConfig()) {
  const cfg = /** @type {Record<string, unknown>} */ (org ?? {});
  const retracted = stringArray(cfg.retractedDomains);
  const base = stringArray(cfg.restrictedDomains);
  const curated = [...base, ...stringArray(cfg.openModeExtraDomains)];
  const byMode =
    mode === "open" ? [...curated, "*"] : mode === "restricted" ? curated : base;
  const allowedDomains = canonicalRules(byMode).filter((d) => !isRetracted(d, retracted));
  return {
    enabled: true,
    network: { allowedDomains, deniedDomains: canonicalRules(retracted), ...NETWORK_OFF_BY_POLICY },
    filesystem: {
      denyRead: [...DENY_READ, agentDirectory()],
      allowRead: [...ALLOW_READ],
      allowWrite: [...ALLOW_WRITE],
      denyWrite: [...DENY_WRITE, agentDirectory(), PKG_ROOT, "~/.context", "~/.agents", ".agents"],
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
 * too — both names reach the same inode — so: rewrite each concrete deny
 * home-anchored/absolute entry in a materialized profile to its realpath.
 * Globs and project-relative entries (".", ".env", ".pi/…") pass through —
 * they are resolved per-project by Pion, not here. Non-existent paths
 * pass through for the runtime to handle. Linux-only: Seatbelt has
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
      return p; // missing path — retain the policy for runtime handling
    }
  };
  const fs = config.filesystem;
  return {
    ...config,
    filesystem: {
      denyRead: uniq(fs.denyRead.map(resolveEntry)),
      // Not what is allowed: that is resolved, and judged, when the sandbox
      // rules are built. A command could replace such a folder by a link, and
      // this result is saved.
      allowRead: fs.allowRead,
      allowWrite: fs.allowWrite,
      denyWrite: uniq(fs.denyWrite.map(resolveEntry)),
    },
  };
}

/**
 * Whether an absolute path is a Pion runtime root (an installed ~/.pion/dist,
 * or a checkout run in place via $PION_DIR). Both carry org-config.json and
 * bin/pion, which nothing else does. A path that no longer exists answers
 * false and is therefore left alone: it grants no reach either way, and
 * guessing about paths we cannot inspect is how a merge starts deleting
 * things a user meant to keep.
 * @param {string} p
 * @returns {boolean}
 */
function isPionRootOnDisk(p) {
  return existsSync(join(p, "org-config.json")) && existsSync(join(p, "bin", "pion"));
}

/**
 * Merge whatever is on disk into the profile this mode requires. `existing` is
 * deliberately typed as unknown: it is raw JSON from a user-editable file, so
 * every field is validated here rather than trusted (see stringArray).
 * Superseded PION runtime roots are dropped from allowRead: PKG_ROOT is baked
 * into the base list, so every distinct $PION_DIR a repo has seen would
 * otherwise accumulate there permanently, indistinguishable from a user grant
 * and with no retraction path (there is no filesystem counterpart to
 * retractedDomains). Only paths that still exist AND still look like a Pion
 * root are removed; genuine grants and vanished paths survive untouched.
 * @param {unknown} existing
 * @param {"closed"|"restricted"|"open"} mode
 * @param {OrgDomains|unknown} [org]
 * @param {{isPionRoot?: (p: string) => boolean}} [opts]  injectable for tests
 * @returns {SandboxConfig}
 */
export function reconcileSandbox(existing, mode, org = loadOrgConfig(), opts = {}) {
  const base = baseProfile(mode, org);
  const modeManagedDomains = baseProfile("open", org).network.allowedDomains;
  // Existing may be anything a hand edit or a corrupt write left behind —
  // stringArray below is what makes every read of it safe.
  const on = /** @type {Record<string, unknown>} */ (existing ?? {});
  const net = /** @type {Record<string, unknown>} */ (on.network ?? {});
  const fs = /** @type {Record<string, unknown>} */ (on.filesystem ?? {});
  const domainExtras = minus(canonicalRules(stringArray(net.allowedDomains)), modeManagedDomains);
  // The merge is monotonic, so a domain the org merely DELETES from its lists
  // is indistinguishable from a user grant and survives. Retraction is
  // explicit: org-config.json's retractedDomains kills a domain everywhere,
  // even when a user granted it by hand.
  const retracted = stringArray(/** @type {Record<string, unknown>} */ (org ?? {}).retractedDomains);
  const isPionRoot = opts.isPionRoot ?? isPionRootOnDisk;
  return {
    enabled: true,
    network: {
      allowedDomains: uniq([...base.network.allowedDomains, ...domainExtras]).filter(
        (d) => !isRetracted(d, retracted),
      ),
      deniedDomains: canonicalRules([...retracted, ...stringArray(net.deniedDomains)]),
      // Always Pion's value, never the file's: these are posture, not a grant.
      ...NETWORK_OFF_BY_POLICY,
      // The local-ports grant: a literal true, or absent. Only the project
      // profile's value takes effect (policy.mjs), and never in closed mode.
      ...(net.allowLocalBinding === true ? { allowLocalBinding: true } : {}),
    },
    filesystem: {
      denyRead: uniq([...base.filesystem.denyRead, ...stringArray(fs.denyRead)]),
      allowRead: uniq([
        ...base.filesystem.allowRead,
        ...stringArray(fs.allowRead).filter(
          (p) => !RETIRED_ALLOW_READ.includes(p) &&
            (!p.startsWith("/") || base.filesystem.allowRead.includes(p) || !isPionRoot(p)),
        ),
      ]),
      allowWrite: uniq([...base.filesystem.allowWrite,
        ...stringArray(fs.allowWrite).filter((p) => !RETIRED_ALLOW_WRITE.includes(p))]),
      denyWrite: uniq([...base.filesystem.denyWrite, ...stringArray(fs.denyWrite)]),
    },
  };
}
