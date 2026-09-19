import { normalizeToolPath, resolveToolPath, agentDirectory } from "./paths.mjs";

// Org secret patterns, prompted or blocked by extensions/guard.ts. Kept separate from profiles.mjs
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

// Pion's verdict on each of pi's built-in tools. test/tool-coverage.test.mjs
// checks these against pi's own `allToolNames` on every run, so a pin bump
// that introduces a tool fails the suite instead of slipping through.
//
// Every guarded tool takes a filesystem `path` (or `file_path`) and runs
// UNSANDBOXED in the host process, so extensions/guard.ts is the only thing
// between it and a secret.
export const GUARDED_TOOLS = ["read", "edit", "write", "grep", "find", "ls", "glob"];

// Covered by the OS sandbox (pi-sandbox wraps bash) rather than by the guard.
export const SANDBOXED_TOOLS = ["bash"];

// Never enabled. `powershell` is a second shell that pi-sandbox does NOT wrap
// — it would be an unsandboxed command runner sitting next to the sandboxed
// one. Pion targets Linux/macOS/WSL2, so nothing is lost by refusing it
// outright; bin/pion passes it to --exclude-tools.
export const EXCLUDED_TOOLS = ["powershell"];

// Tools listed above that the PINNED pi does not ship. `powershell` arrives in
// pi 0.85 (the 0.80.x line has it in neither); `glob` is not a coding-agent
// built-in at all, it belongs to pi's separate harness tool set, and is
// guarded pre-emptively in case that ever changes. Naming a tool early costs
// nothing (a verdict on a tool that does not exist never fires) and means a
// bump is safe on arrival rather than merely loud. Entries retire themselves:
// test/tool-coverage.test.mjs fails on any name here the pinned pi now ships.
export const FORWARD_LISTED = ["glob", "powershell"];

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
 * Input forms match Pi; isSecretPath additionally checks resolved symlink targets.
 * Lowercase both sides: conservative over-block on case-sensitive Linux is intentional — a secret guard should err toward blocking.
 * @param {string} filePath
 * @param {string} cwd
 * @returns {string}
 */
export function canonicalKey(filePath, cwd) {
  return normalizeToolPath(filePath, cwd).toLowerCase();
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
  const paths = [canonicalKey(filePath, cwd), resolveToolPath(filePath, cwd).toLowerCase()];
  return paths.some((abs) => [...patterns, agentDirectory()].some((p) => {
    const segments = abs.split("/");
    // Bare pattern (no "/"): match against every segment of the canonical
    // path, so secret-named files are caught anywhere on the filesystem —
    // NOT just under the repo cwd.
    if (!p.includes("/")) return segments.some((s) => globRegExp(p).test(s));
    // Anchored pattern (~/… or absolute): resolve, then glob or prefix match.
    const absP = canonicalKey(p, cwd);
    if (p.includes("*")) return globRegExp(absP).test(abs);
    const realP = resolveToolPath(p, cwd).toLowerCase();
    return [absP, realP].some(root => abs === root || abs.startsWith(root + "/"));
  }));
}
