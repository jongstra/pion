import { homedir } from "node:os";
import { resolve } from "node:path";

// Org secret patterns, hard-blocked for read/edit/write tool calls by
// extensions/guard.ts — never prompted. Kept separate from profiles.mjs
// DENY_READ/DENY_WRITE, which drive the OS sandbox layer.
export const SECRET_PATTERNS = [
  "~/.ssh", "~/.aws", "~/.gnupg", "~/.kube", "~/.docker", "~/.config/gcloud",
  // Git HTTPS credentials: the store-helper file and the gh CLI token.
  "~/.git-credentials", "~/.config/gh",
  // Registry credentials: publish tokens turn an allowlisted registry into
  // an exfil channel. ~/.npmrc is tool-layer only (OS deny would break npm's
  // registry config reads); ~/.netrc and ~/.pypirc are also OS-denied.
  "~/.netrc", "~/.npmrc", "~/.pypirc",
  // Pion's own config home: the endpoint API key (auth.json) AND session
  // transcripts — everything the model saw, at rest. Never agent-readable.
  "~/.pion/agent",
  // Bare names (no "/") match that file or directory name ANYWHERE on the
  // filesystem, not just under the repo — a key file is a key file wherever
  // it lives.
  ".env", ".env.*",
  "*.pem", "*.key", "*.p12", "*id_rsa*", "*id_ed25519*",
];

/** @type {Map<string, RegExp>} */
const regexCache = new Map();

/**
 * Glob → anchored case-insensitive RegExp. Only `*` is a wildcard; every
 * other character (including `?`) is literal. Cached: patterns are static
 * and this runs on every guarded tool call.
 * @param {string} glob
 * @returns {RegExp}
 */
function globRegExp(glob) {
  let re = regexCache.get(glob);
  if (!re) {
    re = new RegExp(`^${glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`, "i");
    regexCache.set(glob, re);
  }
  return re;
}

/**
 * Canonical comparison key for a path: absolute, lowercased, `~` expanded.
 * NOTE: purely lexical — symlinks are not dereferenced. OS-level denyWrite still applies to the symlink target; tool-layer reads via symlink are a known limitation.
 * Lowercase both sides: conservative over-block on case-sensitive Linux is intentional — a secret guard should err toward blocking.
 * @param {string} filePath
 * @param {string} cwd
 * @returns {string}
 */
export function canonicalKey(filePath, cwd) {
  return resolve(cwd, filePath.replace(/^~(?=$|\/)/, homedir())).toLowerCase();
}

/**
 * Resolve how the secret guard reacts: "prompt" (ask the user once per session
 * per file) or "block" (hard-deny, never prompted). Per-repo policy.json
 * (`secretGuard`) overrides org config (`secretGuardMode`); default "prompt".
 * Unknown values fall back to "prompt".
 * @param {{secretGuard?: string}} policy
 * @param {{secretGuardMode?: string}} org
 * @returns {"prompt"|"block"}
 */
export function resolveGuardMode(policy, org) {
  const v = policy.secretGuard ?? org.secretGuardMode ?? "prompt";
  return v === "block" ? "block" : "prompt";
}

/**
 * @param {string} filePath
 * @param {string} cwd
 * @param {string[]} [patterns]
 * @returns {boolean}
 */
export function isSecretPath(filePath, cwd, patterns = SECRET_PATTERNS) {
  const abs = canonicalKey(filePath, cwd);
  const segments = abs.split("/");
  return patterns.some((p) => {
    // Bare pattern (no "/"): match against every segment of the canonical
    // path, so secret-named files are caught anywhere on the filesystem —
    // NOT just under the repo cwd.
    if (!p.includes("/")) return segments.some((s) => globRegExp(p).test(s));
    // Anchored pattern (~/… or absolute): resolve, then glob or prefix match.
    const absP = canonicalKey(p, cwd);
    if (p.includes("*")) return globRegExp(absP).test(abs);
    return abs === absP || abs.startsWith(absP + "/");
  });
}
