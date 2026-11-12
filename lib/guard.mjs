import { normalizeToolPath, resolveToolPath, agentDirectory } from "./paths.mjs";

// Credential stores in the home folder that no coding task needs. One list,
// used three ways: the file tools refuse them (SECRET_PATTERNS below), and the
// OS sandbox denies both reading and writing them (profiles.mjs).
export const CREDENTIAL_PATHS = [
  "~/.ssh", "~/.aws", "~/.gnupg", "~/.kube", "~/.docker", "~/.config/gcloud",
  "~/.azure", "~/.config/op", "~/.vault-token", "~/.terraform.d/credentials.tfrc.json",
  // Git HTTPS credentials: the store-helper file and the gh CLI token.
  "~/.git-credentials", "~/.config/gh",
  // Pure registry credential files: publish tokens turn an allowlisted
  // registry into an exfiltration channel.
  "~/.netrc", "~/.pypirc", "~/.cargo/credentials.toml", "~/.gem/credentials",
  // Shell history routinely contains pasted tokens and passwords.
  "~/.bash_history", "~/.zsh_history", "~/.local/share/fish/fish_history",
  // Other coding agents, plain pi included: login tokens and full transcripts.
  "~/.pi/agent", "~/.claude", "~/.codex", "~/.gemini",
  // Keychains and browser profiles (saved logins, session cookies).
  "~/Library/Keychains", "~/Library/Cookies",
  "~/Library/Application Support/Google/Chrome", "~/Library/Application Support/Firefox",
  "~/.config/google-chrome", "~/.config/chromium", "~/.mozilla",
  // Pion's own config home: the endpoint API key (auth.json) AND session
  // transcripts — everything the model saw, at rest. Never agent-readable.
  "~/.pion/agent",
];

// Org secret patterns, prompted or blocked by extensions/guard.ts.
export const SECRET_PATTERNS = [
  ...CREDENTIAL_PATHS,
  // Files that mix build configuration with credentials. Builds must read
  // them, so the shell can; the file tools ask first.
  "~/.npmrc", "~/.m2/settings.xml", "~/.gradle/gradle.properties",
  // Bare names (no "/") match that file or directory name ANYWHERE on the
  // filesystem, not just under the repo — a key file is a key file wherever
  // it lives.
  ".env", ".env.*",
  "*.pem", "*.key", "*.p12", "*id_rsa*", "*id_ed25519*",
];

// Templates that `.env.*` would otherwise catch: committed to git and free of
// secrets by convention. A rule that names one of them still denies it.
export const ENV_TEMPLATES = [".env.example", ".env.sample", ".env.template"];

// Pion's verdict on each of pi's built-in tools. test/tool-coverage.test.mjs
// checks these against pi's own `allToolNames` on every run, so a pin bump
// that introduces a tool fails the suite instead of slipping through.
//
// File tools authorize their input path in the host. Recursive searches also
// enforce mandatory exclusions and run through the sandbox.
export const GUARDED_TOOLS = ["read", "edit", "write", "grep", "find", "ls", "glob"];

// Covered by the OS sandbox (Pion wraps bash) rather than by the guard.
export const SANDBOXED_TOOLS = ["bash"];

// Never enabled. `powershell` is a second shell that Pion does NOT wrap
// — it would be an unsandboxed command runner sitting next to the sandboxed
// one. Pion targets Linux/macOS/WSL2, so nothing is lost by refusing it
// outright; bin/pion passes it to --exclude-tools.
export const EXCLUDED_TOOLS = ["powershell"];

// glob belongs to a separate Pi harness; reserve its verdict ahead of adoption.
export const FORWARD_LISTED = ["glob"];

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
 * per file) or "block" (hard-deny, never prompted). "block" wins when either
 * the org config (`secretGuardMode`) or the repo's policy.json (`secretGuard`)
 * asks for it: a repository can tighten the org setting, never relax it.
 * Default and unknown values: "prompt".
 * @param {{secretGuard?: string}} policy
 * @param {{secretGuardMode?: string}} org
 * @returns {"prompt"|"block"}
 */
export function resolveGuardMode(policy, org) {
  return policy.secretGuard === "block" || org.secretGuardMode === "block" ? "block" : "prompt";
}

/**
 * @param {string} filePath
 * @param {string} cwd
 * @param {string[]} [patterns]
 * @returns {boolean}
 */
export function isSecretPath(filePath, cwd, patterns = SECRET_PATTERNS) {
  return matchesDeniedPath(filePath, cwd, [...patterns, agentDirectory()]);
}

/** Deny rules match lexical names and real targets; bare names apply at every depth.
 * @param {string} filePath @param {string} cwd @param {string[]} patterns */
export function matchesDeniedPath(filePath, cwd, patterns) {
  const paths = [canonicalKey(filePath, cwd), resolveToolPath(filePath, cwd).toLowerCase()];
  return paths.some((abs) => patterns.some((p) => {
    const segments = abs.split("/");
    // Bare pattern (no "/"): match against every segment of the canonical
    // path, so secret-named files are caught anywhere on the filesystem —
    // NOT just under the repo cwd.
    if (!p.includes("/")) {
      return segments.some((s) => globRegExp(p).test(s) && !(p === ".env.*" && ENV_TEMPLATES.includes(s)));
    }
    // Anchored pattern (~/… or absolute): resolve, then glob or prefix match.
    const absP = canonicalKey(p, cwd);
    if (p.includes("*")) return globRegExp(absP).test(abs);
    const realP = resolveToolPath(p, cwd).toLowerCase();
    return [absP, realP].some(root => abs === root || abs.startsWith(root.endsWith("/") ? root : root + "/"));
  }));
}
