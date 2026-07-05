import { homedir } from "node:os";
import { resolve } from "node:path";

// Org secret patterns, hard-blocked for read/edit/write tool calls by
// extensions/guard.ts — never prompted. Kept separate from profiles.mjs
// DENY_READ/DENY_WRITE, which drive the OS sandbox layer.
export const SECRET_PATTERNS = [
  "~/.ssh", "~/.aws", "~/.gnupg", "~/.kube", "~/.docker", "~/.config/gcloud",
  ".env", ".env.*", "*/.env", "*/.env.*",
  "*.pem", "*.key", "*.p12", "*id_rsa*", "*id_ed25519*",
];

/**
 * @param {string} filePath
 * @param {string} cwd
 * @param {string[]} [patterns]
 * @returns {boolean}
 */
export function isSecretPath(filePath, cwd, patterns = SECRET_PATTERNS) {
  const abs = resolve(cwd, filePath.replace(/^~(?=$|\/)/, homedir()));
  return patterns.some((p) => {
    const absP = resolve(cwd, p.replace(/^~(?=$|\/)/, homedir()));
    if (p.includes("*")) {
      const escaped = absP.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
      return new RegExp(`^${escaped}$`).test(abs);
    }
    return abs === absP || abs.startsWith(absP + "/");
  });
}
