import { type as osType } from "node:os";
import { isWithin, normalizeToolPath, resolveToolPath, agentDirectory, wildcardRegExp } from "./paths.mjs";

// Credential stores in the home folder that no coding task needs. One list,
// used three ways: the file tools refuse them (DENIED_PATTERNS below), and the
// OS sandbox denies both reading and writing them (profiles.mjs).
export const CREDENTIAL_PATHS = [
  "~/.ssh", "~/.aws", "~/.gnupg", "~/.kube", "~/.docker", "~/.config/gcloud",
  "~/.azure", "~/.config/op", "~/.vault-token", "~/.terraform.d/credentials.tfrc.json",
  // Git HTTPS credentials (both store-helper locations) and the tokens of
  // the GitHub, GitLab and Copilot command-line tools.
  "~/.git-credentials", "~/.config/git/credentials", "~/.config/gh", "~/.config/glab-cli", "~/.config/github-copilot",
  // Context's site cookies and tokens are separate from its offline packages.
  "~/.context/auth.json",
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
export const ENV_FILE_NAMES = [".env", ".env.*"];
export const DENIED_PATTERNS = [...CREDENTIAL_PATHS, ...ENV_FILE_NAMES];

// Key material by file name, wherever it lives.
export const KEY_FILE_NAMES = ["*.pem", "*.key", "*.p12", "*id_rsa*", "*id_ed25519*"];
export const SECRET_FILE_NAMES = [...ENV_FILE_NAMES, ...KEY_FILE_NAMES];

// Ask first: the file tools prompt (or refuse, when the guard mode is "block");
// the shell can read these without a prompt, because the OS sandbox cannot ask
// mid-command. So this label is for files the shell must read anyway: build
// settings that mix configuration with credentials, and key files a project
// legitimately ships (test certificates). Writing key files is denied outright.
export const BUILD_SETTINGS = [
  "~/.npmrc", "~/.config/pip/pip.conf", "~/.pip/pip.conf", "~/.yarnrc.yml", "~/.condarc",
  "~/.bunfig.toml", "~/.config/.bunfig.toml", "~/.m2/settings.xml", "~/.gradle/gradle.properties",
];
export const ASK_FIRST_PATTERNS = [...BUILD_SETTINGS, ...KEY_FILE_NAMES];

export const SECRET_PATTERNS = [...DENIED_PATTERNS, ...ASK_FIRST_PATTERNS];

// Templates that `.env.*` would otherwise catch: committed to git and free of
// secrets by convention. A rule that names one of them still denies it.
export const ENV_TEMPLATES = [".env.example", ".env.sample", ".env.template"];

// Pion's verdict on each of pi's built-in tools. test/tool-coverage.test.mjs
// checks these against pi's own `allToolNames` on every run, so a pin bump
// that introduces a tool fails the suite instead of slipping through.
//
// File tools pass through authorizeFile. Bash runs under the OS sandbox.
// PowerShell would be a second, unwrapped shell and must stay disabled.
const tools = {
  read: 'inspect', grep: 'search', find: 'search', ls: 'search',
  edit: 'change', write: 'change', bash: 'shell', powershell: 'disabled',
};
/** @param {string} route */
const names = route => Object.entries(tools).filter(([, kind]) => kind === route).map(([name]) => name);
export const SEARCH_TOOLS = names('search');
export const REVIEW_TOOLS = [...names('inspect'), ...SEARCH_TOOLS];
export const WRITE_TOOLS = names('change');
export const GUARDED_TOOLS = [...REVIEW_TOOLS, ...WRITE_TOOLS];
export const SANDBOXED_TOOLS = names('shell');
export const EXCLUDED_TOOLS = names('disabled');
export const WORK_TOOLS = [...GUARDED_TOOLS, ...SANDBOXED_TOOLS];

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
  return oneName(normalizeToolPath(filePath, cwd).toLowerCase());
}

/** macOS shows the data volume, the home folders with it, a second time under
 * /System/Volumes/Data. A rule names one of the two, so both are read as the
 * usual one. @param {string} path absolute, lower case */
const oneName = path => osType() === "Darwin" ? path.replace(/^\/system\/volumes\/data(?=\/)/, "") : path;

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

// Explicit paths and recursive search share the same sensitive names.
export const secretPatterns = (patterns = SECRET_PATTERNS) => [...patterns, agentDirectory()];

/** @param {string} filePath @param {string} cwd @param {string[]} [patterns]
 * @param {Map<string, string[]>} [roots] */
export function isSecretPath(filePath, cwd, patterns = SECRET_PATTERNS, roots) {
  return matchesDeniedPath(filePath, cwd, secretPatterns(patterns), roots);
}

/** A rule with a dangling link still closes its original name.
 * @param {string} pattern @param {string} cwd */
function denyRoots(pattern, cwd) {
  const name = canonicalKey(pattern, cwd);
  try { return [name, oneName(resolveToolPath(pattern, cwd).toLowerCase())]; }
  catch { return [name]; }
}

/** Deny rules match lexical names and real targets; bare names apply at every depth.
 * @param {string} filePath @param {string} cwd @param {string[]} patterns
 * @param {Map<string, string[]>} [roots] Only share resolved rules within one synchronous decision or listing in one cwd. */
export function matchesDeniedPath(filePath, cwd, patterns, roots = new Map()) {
  // By its name first: a denied path that leads nowhere is denied, not an error.
  // One that no rule names is still refused by whoever asked, as before.
  function matches(/** @type {string} */ abs) {
    const segments = abs.split("/");
    return patterns.some(p => {
      if (!p.includes("/")) {
        const pattern = denyRegExp(p);
        return segments.some(s => pattern.test(s) && !(p === ".env.*" && ENV_TEMPLATES.includes(s)));
      }
      if (p.includes("*")) return denyRegExp(canonicalKey(p, cwd)).test(abs);
      let names = roots.get(p);
      if (!names) {
        names = denyRoots(p, cwd);
        roots.set(p, names);
      }
      return names.some(root => isWithin(abs, root));
    });
  }
  const named = canonicalKey(filePath, cwd);
  if (matches(named)) return true;
  const actual = oneName(resolveToolPath(filePath, cwd).toLowerCase());
  return actual !== named && matches(actual);
}
