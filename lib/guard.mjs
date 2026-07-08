import { homedir } from "node:os";
import { resolve } from "node:path";

// Org secret patterns, hard-blocked for read/edit/write tool calls by
// extensions/guard.ts — never prompted. Kept separate from profiles.mjs
// DENY_READ/DENY_WRITE, which drive the OS sandbox layer.
export const SECRET_PATTERNS = [
  "~/.ssh", "~/.aws", "~/.gnupg", "~/.kube", "~/.docker", "~/.config/gcloud",
  // Git HTTPS credentials: the store-helper file and the gh CLI token.
  "~/.git-credentials", "~/.config/gh",
  // Pion's credential store (the endpoint API key lives here).
  "~/.pion/agent/auth.json",
  ".env", ".env.*", "*/.env", "*/.env.*",
  "*.pem", "*.key", "*.p12", "*id_rsa*", "*id_ed25519*",
];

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
  return patterns.some((p) => {
    const absP = canonicalKey(p, cwd);
    if (p.includes("*")) {
      const escaped = absP.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
      return new RegExp(`^${escaped}$`, "i").test(abs);
    }
    return abs === absP || abs.startsWith(absP + "/");
  });
}
