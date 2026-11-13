import { normalizeToolPath, resolveToolPath, agentDirectory } from "./paths.mjs";

// Credential stores in the home folder that no coding task needs. One list,
// used three ways: the file tools refuse them (DENIED_PATTERNS below), and the
// OS sandbox denies both reading and writing them (profiles.mjs).
export const CREDENTIAL_PATHS = [
  "~/.ssh", "~/.aws", "~/.gnupg", "~/.kube", "~/.docker", "~/.config/gcloud",
  "~/.azure", "~/.config/op", "~/.vault-token", "~/.terraform.d/credentials.tfrc.json",
  // Git HTTPS credentials (both store-helper locations) and the tokens of
  // the GitHub, GitLab and Copilot command-line tools.
  "~/.git-credentials", "~/.config/git/credentials", "~/.config/gh", "~/.config/glab-cli", "~/.config/github-copilot",
  // Data tools. A login for a host the agent can reach (Hugging Face is on
  // the restricted-mode list) is a way to upload files as the user.
  "~/.cache/huggingface/token", "~/.cache/huggingface/stored_tokens", "~/.huggingface",
  "~/.kaggle", "~/.config/kaggle", "~/.config/rclone", "~/.databrickscfg",
  // Pure credential files of more tools: object storage, Pulumi, and the
  // age keys sops decrypts with.
  "~/.s3cfg", "~/.boto", "~/.pulumi/credentials.json", "~/.config/sops", "~/Library/Application Support/sops",
  // Database passwords, and client histories that hold typed ones.
  "~/.pgpass", "~/.my.cnf", "~/.psql_history", "~/.mysql_history",
  // Password stores and container registry logins.
  "~/.password-store", "~/.local/share/keyrings", "~/.config/containers/auth.json",
  // Pure registry credential files: publish tokens turn an allowlisted
  // registry into an exfiltration channel.
  "~/.netrc", "~/.pypirc", "~/.cargo/credentials.toml", "~/.gem/credentials",
  // Shell history routinely contains pasted tokens and passwords.
  "~/.bash_history", "~/.zsh_history", "~/.local/share/fish/fish_history",
  "~/.python_history", "~/.history",
  // Shell start files, and environment files in the home folder: people keep
  // `export SOME_KEY=…` there. Commands run without them (`/bin/bash`, the
  // host's own environment list), so nothing needs to read them.
  "~/.zshenv", "~/.zprofile", "~/.zshrc", "~/.zlogin", "~/.zlogout",
  "~/.bashrc", "~/.bash_profile", "~/.bash_login", "~/.bash_logout", "~/.profile",
  "~/.config/fish", "~/.env", "~/.envrc",
  // 1Password: its command-line tool and the app's local data.
  "~/.1password", "~/.op", "~/Library/Application Support/1Password",
  "~/Library/Group Containers/2BUA8C4S2C.com.1password", "~/Library/Containers/com.1password.1password",
  // Other coding agents, plain pi included: login tokens and full transcripts.
  "~/.pi/agent", "~/.claude", "~/.codex", "~/.gemini",
  "~/.config/opencode", "~/.local/share/opencode", "~/.config/goose", "~/.local/share/goose",
  "~/.aider.conf.yml", "~/.continue", "~/.cursor", "~/Library/Application Support/Cursor", "~/.config/Cursor",
  // Keychains and browser profiles (saved logins, session cookies).
  "~/Library/Keychains", "~/Library/Cookies",
  "~/Library/Application Support/Google/Chrome", "~/Library/Application Support/Firefox",
  "~/.config/google-chrome", "~/.config/chromium", "~/.mozilla",
  // The other common browsers, and mail (Thunderbird keeps mail and saved
  // passwords in its profile). The snap folders are the same profiles on Ubuntu.
  "~/Library/Safari", "~/Library/Application Support/Chromium", "~/Library/Application Support/BraveSoftware",
  "~/Library/Application Support/Microsoft Edge", "~/Library/Application Support/Arc", "~/Library/Thunderbird",
  "~/.config/BraveSoftware", "~/.config/microsoft-edge", "~/.thunderbird",
  "~/snap/firefox", "~/snap/chromium", "~/snap/thunderbird",
  "~/Library/Application Support/Vivaldi", "~/Library/Application Support/com.operasoftware.Opera",
  "~/.config/vivaldi", "~/.config/opera",
  // macOS: messages, mail, Safari's own data and iPhone backups. The system
  // guards these too, but not for a terminal with full disk access.
  "~/Library/Messages", "~/Library/Mail", "~/Library/Containers/com.apple.Safari",
  "~/Library/Application Support/MobileSync",
  // Pion's own config home: the endpoint API key (auth.json) AND session
  // transcripts — everything the model saw, at rest. Never agent-readable.
  "~/.pion/agent",
];

// Every secret pattern carries exactly one label.
//
// Denied: no prompt, no grant. The file tools refuse these and the OS sandbox
// denies the shell too (profiles.mjs uses this list as its read denials).
// Bare names (no "/") match that file or folder name ANYWHERE on the
// filesystem, not just under the project.
export const DENIED_PATTERNS = [...CREDENTIAL_PATHS, ".env", ".env.*"];

// Key material by file name, wherever it lives.
export const KEY_FILE_NAMES = ["*.pem", "*.key", "*.p12", "*id_rsa*", "*id_ed25519*"];

// Ask first: the file tools prompt (or refuse, when the guard mode is "block");
// the shell can read these without a prompt, because the OS sandbox cannot ask
// mid-command. So this label is for files the shell must read anyway: build
// settings that mix configuration with credentials, and key files a project
// legitimately ships (test certificates). Writing key files is denied outright.
export const ASK_FIRST_PATTERNS = ["~/.npmrc", "~/.m2/settings.xml", "~/.gradle/gradle.properties",
  "~/.config/pip/pip.conf", "~/.pip/pip.conf", "~/.yarnrc.yml", "~/.condarc",
  "~/.bunfig.toml", "~/.config/.bunfig.toml", ...KEY_FILE_NAMES];

export const SECRET_PATTERNS = [...DENIED_PATTERNS, ...ASK_FIRST_PATTERNS];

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
// outright; the launcher passes it to --exclude-tools.
export const EXCLUDED_TOOLS = ["powershell"];

// glob belongs to a separate Pi harness; reserve its verdict ahead of adoption.
export const FORWARD_LISTED = ["glob"];

/** @type {Map<string, RegExp>} */
const regexCache = new Map();

/**
 * Pion's own wildcard rule, for deny lists and grants alike: `*` matches any
 * run of characters, `/` included; every other character (including `?`) is
 * literal. Cached: patterns are static and this runs on every guarded tool
 * call. Deny lists compare case-insensitively (over-blocking on Linux is the
 * safe side); grants compare exactly.
 * @param {string} pattern
 * @param {{ignoreCase?: boolean}} [options]
 * @returns {RegExp}
 */
export function wildcardRegExp(pattern, { ignoreCase = false } = {}) {
  const key = `${ignoreCase ? "i" : "s"}:${pattern}`;
  let re = regexCache.get(key);
  if (!re) {
    re = new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`, ignoreCase ? "i" : "");
    regexCache.set(key, re);
  }
  return re;
}
const denyRegExp = (/** @type {string} */ pattern) => wildcardRegExp(pattern, { ignoreCase: true });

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
      return segments.some((s) => denyRegExp(p).test(s) && !(p === ".env.*" && ENV_TEMPLATES.includes(s)));
    }
    // Anchored pattern (~/… or absolute): resolve, then glob or prefix match.
    const absP = canonicalKey(p, cwd);
    if (p.includes("*")) return denyRegExp(absP).test(abs);
    const realP = resolveToolPath(p, cwd).toLowerCase();
    return [absP, realP].some(root => abs === root || abs.startsWith(root.endsWith("/") ? root : root + "/"));
  }));
}
