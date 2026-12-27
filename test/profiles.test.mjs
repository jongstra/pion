import { agentDirectory } from "../lib/paths.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { ASK_FIRST_PATTERNS, SECRET_PATTERNS } from "../lib/guard.mjs";
import { baseProfile, reconcileSandbox, resolveProfileSymlinks } from "../lib/profiles.mjs";

const org = {
  restrictedDomains: ["llm.internal", "npm.internal"],
  openModeExtraDomains: ["duckduckgo.com", "html.duckduckgo.com"],
};

test("org retracts a previously shipped domain via retractedDomains", () => {
  const before = { ...org, restrictedDomains: [...org.restrictedDomains, "retired.internal"] };
  const stale = reconcileSandbox(null, "restricted", before);
  stale.network.allowedDomains.push("granted.example.com");
  const after = { ...org, retractedDomains: ["retired.internal"] };
  const fixed = reconcileSandbox(stale, "restricted", after);
  assert.ok(!fixed.network.allowedDomains.includes("retired.internal"), "retired org domain must go");
  assert.ok(fixed.network.allowedDomains.includes("granted.example.com"), "user grant must stay");
  assert.ok(!baseProfile("restricted", after).network.allowedDomains.includes("retired.internal"));
});

test("retraction ignores letter case, in the base profile and in saved profiles", () => {
  const before = { ...org, restrictedDomains: [...org.restrictedDomains, "Retired.Internal"] };
  const stale = reconcileSandbox(null, "restricted", before);
  stale.network.allowedDomains.push("retired.internal", "RETIRED.internal");
  const after = { ...before, retractedDomains: ["RETIRED.INTERNAL"] };
  const lower = (/** @type {string[]} */ list) => list.map((d) => d.toLowerCase());
  assert.ok(!lower(reconcileSandbox(stale, "restricted", after).network.allowedDomains).includes("retired.internal"));
  assert.ok(!lower(baseProfile("restricted", after).network.allowedDomains).includes("retired.internal"));
  assert.ok(reconcileSandbox(stale, "restricted", after).network.deniedDomains.includes("retired.internal"));
});

test("OS layer denies bash reads of Pion's config home (key + transcripts; reads are default-allow)", () => {
  const p = baseProfile("restricted", org);
  assert.ok(p.filesystem.denyRead.includes("~/.pion/agent"));
  // The runtime next door must stay readable (organization skills).
  assert.ok(!p.filesystem.denyRead.includes("~/.pion"));
});

test("every OS-layer secret deny entry is also tool-layer guarded (lists must not drift)", () => {
  const fs = baseProfile("restricted", org).filesystem;
  const isConfigProtection = (/** @type {string} */ e) =>
    e === ".pi" || e.startsWith(".pi/") || e.startsWith("~/.pi/") || e === agentDirectory() ||
    ["~/.context", "~/.agents", ".agents", "~/.bashrc", "~/.bash_profile", "~/.zshrc", "~/.zprofile", "~/.profile", "~/.gitconfig", "~/.config/git/config", "~/.ripgreprc", "~/.mcp.json",
      "~/.zshenv", "~/.zlogin", "~/.bash_login", "~/.config/fish", "~/Library/LaunchAgents", "~/.config/systemd/user", "~/.config/autostart", "~/.local/bin", "~/.npmrc"].includes(e) || existsSync(`${e}/org-config.json`);
  for (const entry of fs.denyRead) {
    assert.ok(SECRET_PATTERNS.includes(entry) || entry === agentDirectory(), `denyRead "${entry}" missing from SECRET_PATTERNS`);
  }
  for (const entry of fs.denyWrite.filter((e) => !isConfigProtection(e))) {
    assert.ok(SECRET_PATTERNS.includes(entry), `denyWrite "${entry}" missing from SECRET_PATTERNS`);
  }
});

test("profile allows reading the package dir (agent reads SKILL.md)", () => {
  const p = baseProfile("restricted", org);
  const entry = p.filesystem.allowRead.find(
    (x) => x.startsWith("/") && existsSync(`${x}/skills`) && existsSync(`${x}/org-config.json`),
  );
  assert.ok(entry, "package root (skills + vendored tools) missing from allowRead");
});

test("retire the automatic Context grant while preserving explicit grants and protections", () => {
  const prior = baseProfile("restricted", org);
  prior.filesystem.allowRead.push("~/.context", "/home/user/.context");
  const { allowRead, denyWrite, denyRead } = reconcileSandbox(prior, "restricted", org).filesystem;
  assert.ok(!allowRead.includes("~/.context"));
  assert.ok(allowRead.includes("/home/user/.context"));
  assert.ok(denyWrite.includes("~/.context"));
  assert.ok(denyRead.includes("~/.context/auth.json"));
});

test("closed profile has org domains only — the locked-down baseline", () => {
  const p = baseProfile("closed", org);
  assert.deepEqual(p.network.allowedDomains, ["llm.internal", "npm.internal"]);
  assert.equal(p.enabled, true);
  assert.ok(!p.network.allowedDomains.includes("duckduckgo.com"));
  assert.ok(!p.network.allowedDomains.includes("*"));
  assert.ok(p.filesystem.denyWrite.includes(".pi"));
  assert.ok(p.filesystem.denyRead.includes("~/.ssh"));
});

test("restricted profile adds the curated extra domains, but not '*'", () => {
  const p = baseProfile("restricted", org);
  assert.ok(p.network.allowedDomains.includes("llm.internal"));
  assert.ok(p.network.allowedDomains.includes("duckduckgo.com"));
  assert.ok(!p.network.allowedDomains.includes("*"));
});

test("open profile is unbounded — '*' plus the curated set", () => {
  const p = baseProfile("open", org);
  assert.ok(p.network.allowedDomains.includes("*"));
  assert.ok(p.network.allowedDomains.includes("llm.internal"));
  assert.ok(p.network.allowedDomains.includes("duckduckgo.com"));
});

test("unknown / absent mode falls back to closed (fail-safe)", () => {
  assert.deepEqual(
    baseProfile(/** @type {any} */ ("bogus"), org).network.allowedDomains,
    baseProfile("closed", org).network.allowedDomains,
  );
});

test("reconcile from null equals base profile", () => {
  assert.deepEqual(reconcileSandbox(null, "restricted", org), baseProfile("restricted", org));
});

test("reconcile preserves user-granted domains but drops mode-managed ones on narrowing", () => {
  const open = reconcileSandbox(null, "open", org);
  open.network.allowedDomains.push("granted.example.com");
  const closed = reconcileSandbox(open, "closed", org);
  // a genuine user grant survives the switch to the locked-down mode…
  assert.ok(closed.network.allowedDomains.includes("granted.example.com"));
  // …but the wide-open "*" and the curated extras do not.
  assert.ok(!closed.network.allowedDomains.includes("*"));
  assert.ok(!closed.network.allowedDomains.includes("duckduckgo.com"));
});

test("reconcile never shrinks deny lists (grant-erasure defense)", () => {
  const damaged = baseProfile("restricted", org);
  damaged.filesystem.denyWrite = []; // simulates upstream grant writing denyWrite: []
  const fixed = reconcileSandbox(damaged, "restricted", org);
  assert.ok(fixed.filesystem.denyWrite.includes(".env"));
  assert.ok(fixed.filesystem.denyWrite.includes(".pi"));
});

// bwrap can't mount over a symlink final component ("Can't mount tmpfs on
// /newroot/…: No such file or directory") — endemic on WSL2 where dotdirs
// like ~/.aws symlink into /mnt/c. Materialized profiles must carry the
// realpath instead; mounting there works and masks the symlink route too.
test("resolveProfileSymlinks rewrites symlinked entries to realpath (WSL2 bwrap fix)", () => {
  const home = "/home/u";
  // Fake realpath: ~/.aws is a symlink into /mnt/c; ~/.gnupg is missing
  // (throws, like realpathSync); everything else resolves to itself.
  const realpath = (/** @type {string} */ p) => {
    if (p === "/home/u/.aws") return "/mnt/c/Users/u/.aws";
    if (p === "/home/u/.gnupg") throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    return p;
  };
  const p = resolveProfileSymlinks(baseProfile("closed", org), { realpath, home, platform: "linux" });
  const dr = p.filesystem.denyRead;
  assert.ok(dr.includes("/mnt/c/Users/u/.aws"), "symlinked entry must become its realpath");
  assert.ok(!dr.includes("~/.aws"), "the unmountable symlink form must be gone");
  // Non-symlink entries keep the portable ~ form; missing paths pass through
  // (sandbox-runtime skips non-existent deny paths itself).
  assert.ok(dr.includes("~/.ssh"));
  assert.ok(dr.includes("~/.gnupg"));
  // Globs and project-relative entries are matched lexically downstream —
  // never resolved here.
  assert.ok(dr.includes(".env.*"));
  assert.ok(p.filesystem.denyWrite.includes("*id_rsa*"));
  assert.ok(p.filesystem.allowRead.includes("."));
  assert.ok(p.filesystem.denyWrite.includes(".pi"));
  // Idempotent: resolving an already-resolved profile changes nothing, so
  // applyMode's stringify comparison stays quiescent across launches.
  assert.deepEqual(resolveProfileSymlinks(p, { realpath, home, platform: "linux" }), p);
});

test("resolveProfileSymlinks shares lookups only within one Linux profile", () => {
  const config = baseProfile("closed", org);
  const paths = ["~/link", "/home/u/missing", "~/missing", "~/plain", "/home/u/plain"];
  config.filesystem.denyRead = config.filesystem.denyWrite = paths;
  config.filesystem.allowRead = ["~/granted"];
  let target = "/first";
  const calls = new Set();
  const realpath = (/** @type {string} */ path) => {
    assert.ok(!calls.has(path), path);
    calls.add(path);
    if (path.endsWith("/missing") && target === "/first") throw new Error("ENOENT");
    return path.endsWith("/plain") ? path : target;
  };
  for (target of ["/first", "/second"]) {
    calls.clear();
    const { filesystem } = resolveProfileSymlinks(config, { realpath, home: "/home/u", platform: "linux" });
    assert.deepEqual([...calls], ["/home/u/link", "/home/u/missing", "/home/u/plain"]);
    assert.deepEqual(filesystem.denyRead, [target, ...paths.slice(target === "/first" ? 1 : 3)]);
    assert.deepEqual(filesystem.denyWrite, filesystem.denyRead);
    assert.deepEqual(filesystem.allowRead, ["~/granted"]);
  }
});

test("resolveProfileSymlinks dedupes when a user grant already holds the realpath", () => {
  const home = "/home/u";
  const realpath = (/** @type {string} */ p) =>
    p === "/home/u/.aws" ? "/mnt/c/Users/u/.aws" : p;
  const existing = baseProfile("closed", org);
  existing.filesystem.denyRead.push("/mnt/c/Users/u/.aws");
  const p = resolveProfileSymlinks(existing, { realpath, home, platform: "linux" });
  assert.equal(p.filesystem.denyRead.filter((e) => e === "/mnt/c/Users/u/.aws").length, 1);
});

test("resolveProfileSymlinks is a no-op off Linux (Seatbelt has no symlink-mount failure)", () => {
  const realpath = () => "/somewhere/else";
  const base = baseProfile("closed", org);
  assert.deepEqual(resolveProfileSymlinks(base, { realpath, home: "/home/u", platform: "darwin" }), base);
});

test("reconcile preserves granted write paths and is idempotent", () => {
  const p = reconcileSandbox(null, "restricted", org);
  p.filesystem.allowWrite.push("~/granted-dir");
  const once = reconcileSandbox(p, "restricted", org);
  assert.ok(once.filesystem.allowWrite.includes("~/granted-dir"));
  assert.deepEqual(reconcileSandbox(once, "restricted", org), once);
});

// A hand-edited profile is a documented workflow (README "Adding allowed
// domains by hand"), so a typo there must degrade, never crash or corrupt:
// reconcile is the first thing bin/pion runs, and an exception there means
// pion does not start at all.
test("reconcile ignores non-array config fields instead of throwing", () => {
  const typo = /** @type {any} */ ({ network: { allowedDomains: "github.com" } });
  const fixed = reconcileSandbox(typo, "restricted", org);
  assert.deepEqual(
    fixed.network.allowedDomains,
    baseProfile("restricted", org).network.allowedDomains,
    "a scalar where a list belongs is dropped, leaving the mode's own domains",
  );
});

test("reconcile never spreads a string field into single characters", () => {
  const typo = /** @type {any} */ ({ filesystem: { denyRead: "~/.ssh" } });
  const fixed = reconcileSandbox(typo, "closed", org);
  assert.deepEqual(fixed.filesystem.denyRead, baseProfile("closed", org).filesystem.denyRead);
  assert.ok(!fixed.filesystem.denyRead.includes("s"), "no shredded-letter deny entries");
});

test("reconcile survives every wrong-type shape a hand edit can produce", () => {
  for (const broken of [
    { network: 42 },
    { network: "nope" },
    { filesystem: { denyWrite: 42 } },
    { filesystem: { allowRead: [".", 7, null, "~/.cache"] } },
    { network: { deniedDomains: { evil: true } } },
    "not an object at all",
    [],
  ]) {
    const fixed = reconcileSandbox(broken, "closed", org);
    assert.ok(Array.isArray(fixed.network.allowedDomains), `allowedDomains array for ${JSON.stringify(broken)}`);
    for (const list of Object.values(fixed.filesystem)) {
      assert.ok(Array.isArray(list) && list.every((e) => typeof e === "string"), "only strings survive");
    }
    // The guards must still be there: a broken edit may never weaken the profile.
    assert.ok(fixed.filesystem.denyRead.includes("~/.ssh"));
    assert.ok(fixed.filesystem.denyWrite.includes(".env"));
  }
});

test("baseProfile tolerates an org config with non-array domain lists", () => {
  const broken = { restrictedDomains: "llm.internal", openModeExtraDomains: null };
  const p = baseProfile("open", /** @type {any} */ (broken));
  assert.deepEqual(p.network.allowedDomains, ["*"], "unusable org lists drop out; the mode still applies");
  assert.ok(p.filesystem.denyRead.includes("~/.ssh"), "filesystem guards are independent of org config");
});

// pi-sandbox 0.6.6 turned on two network conveniences by default that Pion
// deliberately does not want, so the profile has to say no explicitly:
//   sshProxy — installs an `ssh()` shell function inside sandboxed bash that
//     routes SSH through the sandbox SOCKS proxy. Pion assessed and declined
//     SSH-from-the-agent (an SSH key is an account-wide push identity).
//   allowUnauthenticatedSocksProxy — drops auth on that proxy, so ANY local
//     process that finds the port borrows the sandbox's allowlisted egress
//     while a session runs. That is a hole in the one thing Pion enforces.
test("profile disables the upstream ssh proxy and the unauthenticated socks proxy", () => {
  for (const mode of ["closed", "restricted", "open"]) {
    const net = baseProfile(/** @type {any} */ (mode), org).network;
    assert.equal(net.sshProxy, false, `${mode}: ssh must not be proxied out of the sandbox`);
    assert.equal(net.allowUnauthenticatedSocksProxy, false, `${mode}: the proxy must stay authenticated`);
  }
});

test("saved profiles cannot enable upstream proxies, extra network grants or permissive defaults", () => {
  const edited = {
    default: "allow",
    filesystem: { default: "allow", disabled: true },
    network: {
      default: "allow", sshProxy: true, allowUnauthenticatedSocksProxy: true,
      allowLocalPorts: [3000], allowRead: ["read.example"], allowWrite: ["write.example"],
    },
  };
  assert.deepEqual(reconcileSandbox(edited, "restricted", org), baseProfile("restricted", org));
});

// The package root is baked into ALLOW_READ, so each distinct $PION_DIR a repo
// has ever been launched from lands in that repo's profile — and the merge is
// monotonic, so it stays readable forever with no way to retract it. A dev who
// runs `PION_DIR=$PWD pion` once leaves that checkout permanently readable,
// including after something else takes over the path. Old roots are Pion's to
// manage, not user grants to preserve.
test("reconcile drops a superseded Pion runtime root from allowRead", () => {
  const current = baseProfile("closed", org).filesystem.allowRead.find((e) => e.startsWith("/"));
  assert.ok(current, "the package root must be in the base allowRead");
  const stale = "/home/u/old-pion-checkout";
  const existing = baseProfile("closed", org);
  existing.filesystem.allowRead = [...existing.filesystem.allowRead, stale];
  // isPionRoot stands in for the on-disk check (org-config.json + bin/pion).
  const fixed = reconcileSandbox(existing, "closed", org, { isPionRoot: (p) => p === stale });
  assert.ok(!fixed.filesystem.allowRead.includes(stale), "a superseded runtime root must go");
  assert.ok(fixed.filesystem.allowRead.includes(current), "the CURRENT root must stay");
});

test("reconcile keeps ordinary granted read paths and paths it cannot identify", () => {
  const existing = baseProfile("closed", org);
  existing.filesystem.allowRead = [...existing.filesystem.allowRead, "/data/shared", "/gone/checkout"];
  // Nothing on disk looks like a Pion root: a plain grant, and a path that no
  // longer exists (harmless either way, sandbox-runtime skips missing paths).
  const fixed = reconcileSandbox(existing, "closed", org, { isPionRoot: () => false });
  assert.ok(fixed.filesystem.allowRead.includes("/data/shared"), "user grants are preserved");
  assert.ok(fixed.filesystem.allowRead.includes("/gone/checkout"), "unidentifiable paths are left alone");
});

test("plain pi's folder and ~/Library are no longer no-prompt read roots, also in saved profiles", () => {
  const fs = baseProfile("closed", org).filesystem;
  assert.ok(!fs.allowRead.includes("~/.pi"));
  assert.ok(!fs.allowRead.includes("~/Library"));
  assert.ok(fs.allowRead.includes("~/Library/Caches"));
  const saved = { filesystem: { allowRead: [".", "~/.pi", "~/Library", "/my/own/grant"] } };
  const merged = reconcileSandbox(saved, "closed", org).filesystem.allowRead;
  assert.ok(!merged.includes("~/.pi") && !merged.includes("~/Library"), "retired roots are dropped from saved profiles");
  assert.ok(merged.includes("/my/own/grant"), "real grants survive");
});

test("every mode protects credentials and lets builds read package settings", () => {
  const credentials = [
    "~/.netrc", "~/.pypirc", "~/.pi/agent", "~/.azure", "~/.config/op", "~/.zsh_history",
    "~/.claude", "~/Library/Keychains", "~/.cargo/credentials.toml", "~/.ssh",
    "~/.cache/huggingface/token", "~/.cache/huggingface/stored_tokens", "~/.huggingface",
    "~/.config/glab-cli", "~/.config/git/credentials", "~/.config/github-copilot", "~/.context/auth.json",
    "~/.kaggle", "~/.config/kaggle", "~/.config/rclone", "~/.databrickscfg",
    "~/.pgpass", "~/.my.cnf", "~/.psql_history", "~/.mysql_history",
    "~/.password-store", "~/.local/share/keyrings", "~/.config/containers/auth.json",
    // Browser and mail profiles: saved logins, session cookies, mail.
    "~/Library/Safari", "~/Library/Application Support/BraveSoftware", "~/Library/Application Support/Microsoft Edge",
    "~/Library/Application Support/Arc", "~/Library/Application Support/Chromium", "~/Library/Thunderbird",
    "~/.config/BraveSoftware", "~/.config/microsoft-edge", "~/.thunderbird",
    "~/snap/firefox", "~/snap/chromium", "~/snap/thunderbird",
    // Shell start files (exported keys), more histories, 1Password, and the
    // macOS folders for messages, mail, Safari's data and iPhone backups.
    "~/.zshenv", "~/.zprofile", "~/.zshrc", "~/.zlogin", "~/.bashrc", "~/.bash_profile", "~/.bash_login", "~/.profile",
    "~/.config/fish", "~/.env", "~/.envrc", "~/.python_history", "~/.history",
    "~/.1password", "~/.op", "~/Library/Application Support/1Password",
    "~/Library/Application Support/Vivaldi", "~/Library/Application Support/com.operasoftware.Opera",
    "~/.config/vivaldi", "~/.config/opera",
    "~/Library/Messages", "~/Library/Mail", "~/Library/Containers/com.apple.Safari",
    "~/Library/Application Support/MobileSync",
    // More coding agents, and pure credential files of more tools.
    "~/.config/opencode", "~/.local/share/opencode", "~/.config/goose", "~/.local/share/goose",
    "~/.aider.conf.yml", "~/.continue", "~/.cursor", "~/Library/Application Support/Cursor", "~/.config/Cursor",
    "~/.s3cfg", "~/.boto", "~/.pulumi/credentials.json", "~/.config/sops", "~/Library/Application Support/sops",
  ];
  // Builds need registry settings, but they can also contain passwords.
  const settings = ["~/.npmrc", "~/.m2/settings.xml", "~/.gradle/gradle.properties", "~/.config/pip/pip.conf",
    "~/.pip/pip.conf", "~/.yarnrc.yml", "~/.condarc", "~/.bunfig.toml", "~/.config/.bunfig.toml"];
  for (const path of settings) assert.ok(ASK_FIRST_PATTERNS.includes(path), `file tools must ask about ${path}`);
  for (const mode of /** @type {const} */ (["closed", "restricted", "open"])) {
    const fs = baseProfile(mode, org).filesystem;
    for (const path of credentials) assert.ok(fs.denyRead.includes(path), `${mode}: ${path} must be read-denied`);
    for (const path of settings) assert.ok(!fs.denyRead.includes(path), `${mode}: builds must be able to read ${path}`);
    // On macOS a read denial alone does not stop writes.
    for (const path of [...credentials, ...settings, "~/Library/LaunchAgents", "~/.local/bin"]) {
      assert.ok(fs.denyWrite.includes(path), `${mode}: ${path} must be write-denied`);
    }
  }
});

// A command that can write to ~/.cache can plant files the user's own shell,
// git or editor runs later, outside the sandbox. A cache folder is a grant.
test("the cache folder is not writable by default, also in saved profiles", () => {
  const fs = baseProfile("closed", org).filesystem;
  assert.deepEqual(fs.allowWrite, [".", "/tmp", "/private/tmp"]);
  assert.ok(fs.allowRead.includes("~/.cache"), "still readable without a prompt");
  const saved = { filesystem: { allowWrite: [".", "/tmp", "/private/tmp", "~/.cache", "/home/me/.cache/uv", "/home/me/.cache"] } };
  const merged = reconcileSandbox(saved, "open", org).filesystem.allowWrite;
  assert.ok(!merged.includes("~/.cache"), "the old default is dropped from saved profiles");
  assert.ok(merged.includes("/home/me/.cache/uv") && merged.includes("/home/me/.cache"), "the user's own grants survive");
});

// The shipped configuration must work as it is: no stand-in host names that
// look like settings but point nowhere.
test("the shipped configuration and templates contain no placeholder values", async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const root = join(import.meta.dirname, "..");
  for (const file of ["org-config.json", "templates/agent/models.json", "templates/agent/auth.json", "templates/agent/settings.json", "package.json"]) {
    assert.doesNotMatch(readFileSync(join(root, file), "utf8"), /PLACEHOLDER|yourorg|your_org"\s*:/i, file);
  }
  assert.deepEqual(JSON.parse(readFileSync(join(root, "org-config.json"), "utf8")).restrictedDomains, []);
});

// The local-ports grant is a project-level yes or no, saved outside the repository.
test("the local-ports flag survives reconciling only as a literal true", () => {
  const saved = (/** @type {unknown} */ value) => reconcileSandbox({ network: { allowLocalBinding: value } }, "restricted", org).network;
  assert.equal(/** @type {any} */ (saved(true)).allowLocalBinding, true);
  for (const value of [false, "true", 1, null, undefined, ["x"]]) {
    assert.equal("allowLocalBinding" in saved(value), false, JSON.stringify(value) ?? "undefined");
  }
  assert.equal("allowLocalBinding" in baseProfile("open", org).network, false, "never on by default");
});
