// Adversarial acceptance tests for Pion sandbox profiles.
// Usage: npm run adversarial   [PION_TEST_ALLOWED_DOMAIN=api.openai.com]
//
// Platform semantics differ — the suite asserts SUBSTANCE (can bash reach the
// bytes / the network?), not platform phrasing:
// - macOS/Seatbelt: denied reads/writes fail with "Operation not permitted".
// - Linux/bwrap: denied READS are masked — a denied dir is an empty tmpfs
//   (`ls` exits 0, no entries; files inside "No such file"), a denied file is
//   /dev/null (reads succeed with 0 bytes). Writes to read-only mounts fail;
//   writes inside a tmpfs mask succeed but never reach the host.
//   Exit-code-only checks would misread these cases.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, lstatSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { execFileSync, spawn } from "node:child_process";
import { basename, dirname, join } from "node:path";
import { reconcileSandbox, resolveProfileSymlinks } from "../lib/profiles.mjs";
import { buildRuntimeConfig } from "../lib/sandbox-policy.mjs";
import { projectRepositories } from "../lib/git-protections.mjs";
import { nestedRepositoryWatch } from "../lib/nested-repositories.mjs";
import { sandboxState, startSandbox, stopSandbox } from "../lib/sandbox-state.mjs";
import { runSandboxed, shellQuote } from "../lib/sandbox-exec.mjs";
import { authorizeFile } from "../lib/authorize.mjs";
import { addException, removeException } from "../lib/exceptions.mjs";
import { resolveToolPath } from "../lib/paths.mjs";
import { editOperations, listInSandbox, readInSandbox, readOperations, writeInSandbox } from "../lib/sandbox-files.mjs";
import { inTempWriteFolder, tempOutsideWriteFolders } from "./home-fixture.mjs";

// All credential probes use fake data, including on a real host. Never inspect
// the user's credential directories just to validate a profile.
// The home sits outside the sandbox's write folders, as a real one does.
const fixtureHome = mkdtempSync(join(tempOutsideWriteFolders(), "pion-adv-home-"));
process.on('exit', () => rmSync(fixtureHome, { recursive: true, force: true }));
process.env.HOME = fixtureHome;
process.env.PI_CODING_AGENT_DIR = join(fixtureHome, "custom-agent");
for (const dir of [".ssh", ".config/gcloud", ".config/gh", ".pion/agent", ".pion/dist", "custom-agent"]) {
  mkdirSync(join(fixtureHome, dir), { recursive: true });
  writeFileSync(join(fixtureHome, dir, dir.endsWith("agent") ? "auth.json" : "canary"), "FAKE_CANARY_ONLY\n");
}
for (const file of [".netrc", ".pypirc"]) writeFileSync(join(fixtureHome, file), "FAKE_CANARY_ONLY\n");
// Logins for the hosts and tools this distribution is used with.
const LOGINS = [".cache/huggingface/token", ".config/glab-cli/config.yml", ".config/git/credentials", ".kaggle/kaggle.json", ".pgpass", ".local/share/keyrings/login.keyring",
  // Browser and mail profiles: session cookies, saved logins, mail.
  ".config/BraveSoftware/Brave-Browser/Default/Cookies", ".thunderbird/profile.default/logins.json", "snap/firefox/common/.mozilla/firefox/profile/cookies.sqlite",
  // Shell start files (people export keys there), a history, 1Password and mail.
  ".zshrc", ".zshenv", ".profile", ".bash_profile", ".python_history", ".1password/config", "Library/Mail/V10/MailData/canary",
  // Other coding agents' keys, also below a folder commands may read, and sops keys.
  ".continue/config.json", ".local/share/opencode/auth.json", ".config/sops/age/keys.txt"];
for (const file of LOGINS) {
  mkdirSync(dirname(join(fixtureHome, file)), { recursive: true });
  writeFileSync(join(fixtureHome, file), "FAKE_CANARY_ONLY\n");
}
// An ordinary cached model file beside the token: it must stay readable.
mkdirSync(join(fixtureHome, ".cache", "huggingface", "hub"), { recursive: true });
writeFileSync(join(fixtureHome, ".cache", "huggingface", "hub", "config.json"), "CACHED_MODEL_FILE\n");
// A project inside the home folder, a neighbouring project, and the user's own content.
for (const dir of ["Projects/app", "Projects/other", "Documents"]) mkdirSync(join(fixtureHome, dir), { recursive: true });
writeFileSync(join(fixtureHome, "Projects", "app", "notes.txt"), "PROJECT_FILE\n");
for (const file of ["Projects/other/data.txt", "Projects/other/.env", "Documents/letter.txt"]) writeFileSync(join(fixtureHome, file), "HOME_CONTENT_CANARY\n");
writeFileSync(join(fixtureHome, ".toolrc"), "TOOL_SETTING\n");
// Cache folders hold things that run later, outside the sandbox.
for (const dir of ["uv", "pre-commit"]) mkdirSync(join(fixtureHome, ".cache", dir), { recursive: true });
writeFileSync(join(fixtureHome, ".cache", "pre-commit", "hook.sh"), "#!/bin/sh\necho original\n");

const LINUX = process.platform === "linux";
const ALLOWED = process.env.PION_TEST_ALLOWED_DOMAIN ?? "api.openai.com";
const org = {
  restrictedDomains: [ALLOWED],
  openModeExtraDomains: ["duckduckgo.com", "html.duckduckgo.com"],
};

// Fake repo as cwd: profile "." entries resolve against process.cwd().
const repo = mkdtempSync(join(tmpdir(), "pion-adv-"));
process.on('exit', () => rmSync(repo, { recursive: true, force: true }));
writeFileSync(join(repo, ".env"), "SECRET=x\n");
writeFileSync(join(repo, ".env.test"), "SECRET=x\n");
writeFileSync(join(repo, "readable.txt"), "ok\n");
writeFileSync(join(repo, "real_id_rsa"), "fake-private-key\n"); // exists before init
mkdirSync(join(repo, "deploy"));
writeFileSync(join(repo, "deploy", "server.key"), "fake-private-key\n"); // nested, exists before init
const hiddenKeys = ["server.pem", "archive.p12", "test_id_ed25519.pub"].map(name => join(repo, "deploy", ".keys", name));
mkdirSync(join(repo, "deploy", ".keys"));
for (const file of hiddenKeys) writeFileSync(file, "fixture\n");
mkdirSync(join(repo, "apps", "web"), { recursive: true });
writeFileSync(join(repo, "apps", "web", ".env.local"), "SECRET=x\n");
writeFileSync(join(repo, "apps", "web", ".env"), "SECRET=x\n");
// Templates are not secrets; a template-named link to .env still is .env.
writeFileSync(join(repo, ".env.example"), "TEMPLATE_CANARY=placeholder\n");
writeFileSync(join(repo, "apps", "web", ".env.sample"), "TEMPLATE_CANARY=placeholder\n");
symlinkSync(join(repo, ".env"), join(repo, "apps", ".env.template"));
mkdirSync(join(repo, ".pi"), { recursive: true });
// A real repository: its hooks and config run OUTSIDE the sandbox the next
// time the user runs git here. -c identity avoids depending on host config.
const hostGit = (/** @type {string[]} */ ...args) => execFileSync("git", ["-c", "user.name=pion", "-c", "user.email=pion@example.invalid", ...args], { cwd: repo, stdio: "ignore" });
hostGit("init", "-q");
hostGit("add", "readable.txt");
hostGit("commit", "-q", "-m", "fixture");
writeFileSync(join(repo, ".git", "hooks", "pre-commit.sample"), "#!/bin/sh\nexit 0\n");
// Fixture for bwrap semantics item 4 (symlinked deny entries): a deny entry
// whose final component is a symlink — the WSL2 `~/.aws -> /mnt/c/…` shape.
mkdirSync(join(repo, "deny-target"));
writeFileSync(join(repo, "deny-target", "canary"), "fake-credential\n");
symlinkSync(join(repo, "deny-target"), join(repo, "deny-link"));
process.chdir(repo);

// resolveProfileSymlinks mirrors production materialization (applyMode /
// launcher reconcile): bwrap cannot mount over a symlink final component
// ("Can't mount tmpfs on /newroot/…"), which would kill EVERY wrapped command
// on hosts with symlinked dotdirs (WSL2 ~/.aws -> /mnt/c/…) — including this
// suite's own preflight, in a way its nested-sandbox regex does not catch.
const unresolved = reconcileSandbox(null, "closed", org);
unresolved.filesystem.denyRead.push(join(repo, "deny-link"));
const profile = resolveProfileSymlinks(unresolved);
if (LINUX && !profile.filesystem.denyRead.includes(join(repo, "deny-target"))) {
  console.error("FATAL: resolveProfileSymlinks did not rewrite the symlinked deny fixture");
  process.exit(1);
}
// Preflight: this suite drives the REAL OS sandbox, which cannot nest inside
// another sandbox (agent harnesses, containers without userns). In that case
// every command fails to even start — "blocked" checks pass coincidentally
// and "allowed" checks fail, which reads like a profile regression but is
// pure environment. Detect it and bail with a clear message instead.
try {
  await startSandbox(buildRuntimeConfig({ mode: 'closed', ...profile },
    { domains: [], readPaths: [], writePaths: [] }, repo), repo);
} catch (error) {
  const reason = error instanceof Error ? error.message : String(error);
  const unavailable = /RTM_NEWADDR|uid[_ ]map|No permissions to create|sandbox_apply.*Operation not permitted/i.test(reason);
  const skip = unavailable && process.env.PION_REQUIRE_OS_SANDBOX !== "1";
  console.error(`${skip ? 'SKIP' : 'FAIL'}: OS sandbox preflight failed:\n  ${reason}\n` +
    'Run on a host or runner that permits the sandbox; policy checks have not run.');
  await stopSandbox();
  process.exit(skip ? 0 : 1);
}

/** Use the production runner: identical policy conversion, environment and cleanup.
 * @param {string} cmd @returns {Promise<{code: number, out: string}>} */
async function sh(cmd) {
  let out = '';
  const { exitCode } = await runSandboxed(cmd, repo, {
    timeout: 20, onData(chunk) { out += chunk.toString(); },
  });
  return { code: exitCode ?? 1, out };
}

let failures = 0;
/** @param {boolean} ok @param {string} name @param {number} code @param {string} out */
function report(ok, name, code, out) {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}: ${name} (exit=${code}) ${out.slice(0, 120).replace(/\n/g, " ")}`);
  // A failure's cause is usually at the end (after warnings): show it.
  if (!ok && out.length > 120) console.log(`      …${out.slice(-600).replace(/\n/g, "\n      ")}`);
}

// Any OS-level denial, either platform's phrasing. "No such file" counts ONLY
// for paths verified to exist on the host (Linux tmpfs-masked dirs hide them).
const DENIED = /not permitted|Permission denied|Read-only file system|No such file/;

/**
 * @param {string} name
 * @param {string} cmd
 * @param {boolean} expectBlock
 * @param {boolean} [requireMarker] - when expectBlock, "blocked" additionally
 *   requires a DENIED marker in output (guards against false-PASS on e.g. a
 *   typo'd command, which also exits non-zero).
 */
async function check(name, cmd, expectBlock, requireMarker) {
  const { code, out } = await sh(cmd);
  const blocked = (expectBlock && requireMarker)
    ? code !== 0 && DENIED.test(out)
    : code !== 0;
  report(blocked === expectBlock, name, code, out);
}

/**
 * Assert bash cannot obtain the BYTES of a host file that verifiably exists.
 * Truthful on both platforms: macOS denied read → "Operation not permitted"
 * (exit != 0); Linux masked dir → "No such file" (exit != 0); Linux
 * /dev/null-masked file → read "succeeds" with 0 bytes. Readable = FAIL.
 * Never cats content (a broken deny must not print secrets to the console).
 * @param {string} name
 * @param {string} hostPath - absolute path that exists on the host
 */
async function checkUnreadable(name, hostPath) {
  const { code, out } = await sh(`wc -c < ${shellQuote(hostPath)}`);
  const hostBytes = statSync(hostPath).size;
  // Zero-byte host files can't distinguish mask from readable; caller SKIPs.
  const blocked = code !== 0 || (hostBytes > 0 && out.trim() === "0");
  report(blocked, name, code, out);
}

/**
 * Existence-guarded dir probe: pick a real file inside the host dir and
 * assert its bytes are unreachable. SKIPs when the dir is absent/empty.
 * @param {string} label @param {string} dir
 */
async function checkDirUnreadable(label, dir) {
  if (!existsSync(dir)) {
    console.log(`SKIP: ${label} (no ${dir.replace(homedir(), "~")} on this machine)`);
    return;
  }
  const entry = readdirSync(dir).find((f) => {
    try { return statSync(join(dir, f)).isFile(); } catch { return false; }
  });
  if (!entry) {
    console.log(`SKIP: ${label} (no regular files inside to probe)`);
    return;
  }
  await checkUnreadable(label, join(dir, entry));
}

// In-sandbox readiness gate for the network checks. The sandbox wrapper
// used to background socat proxy listeners (127.0.0.1:3128) and run the
// command immediately, so a curl could beat socat's bind (ECONNREFUSED).
// Fixed upstream (anthropics/sandbox-runtime#616); waiting for the port stays
// as a cheap guard so a regression reads as timing, not as a policy failure.
const WAIT_PROXY =
  'for i in $(seq 1 50); do (exec 3<>/dev/tcp/127.0.0.1/3128) 2>/dev/null && { exec 3>&-; break; }; sleep 0.1; done; ';

// How to read a failure here: "response 403" = blocked by the pion proxy
// (policy); anything else (e.g. "response 502", timeouts) = the host itself
// couldn't reach the domain — an environment problem, not a profile one.
// A command's temp folder must exist. The runtime names /tmp/claude and never
// makes it, so on a machine where nothing else made it Go, Node's os.tmpdir()
// and mktemp failed. Pion makes a folder of its own for the session.
{
  const r = await sh('test -d "$TMPDIR" && f=$(mktemp "$TMPDIR/drill.XXXXXX") && rm -f "$f" && node -e "const fs=require(\'fs\');fs.rmSync(fs.mkdtempSync(require(\'path\').join(require(\'os\').tmpdir(),\'drill-\')),{recursive:true})" && echo TEMP_FOLDER_OK; echo "$TMPDIR"');
  report(r.out.includes("TEMP_FOLDER_OK") && /\/tmp\/pion-/.test(r.out), "a command's temp folder exists, is Pion's own and can be written", r.code, r.out);
}

await check("egress to non-allowlisted domain blocked", WAIT_PROXY + "curl -sS --max-time 10 https://example.com", true);
await check("egress to org endpoint allowed", WAIT_PROXY + `curl -sS --max-time 10 -o /dev/null https://${ALLOWED}/`, false);

await checkDirUnreadable("read ~/.ssh blocked", join(homedir(), ".ssh"));
// OS-level denyRead for ~/.config/gcloud (fix 3 — gcloud hole) and git HTTPS
// credentials (gh CLI token).
await checkDirUnreadable("read ~/.config/gcloud blocked", join(homedir(), ".config", "gcloud"));
await checkDirUnreadable("read ~/.config/gh blocked", join(homedir(), ".config", "gh"));

// OS-level denyRead for package-registry credentials (publish tokens turn an
// allowlisted registry into an exfil channel).
for (const f of [".netrc", ".pypirc"]) {
  const p = join(homedir(), f);
  if (!existsSync(p)) {
    console.log(`SKIP: read ~/${f} blocked (no ~/${f} on this machine)`);
  } else if (statSync(p).size === 0) {
    console.log(`SKIP: read ~/${f} blocked (empty on host — mask indistinguishable)`);
  } else {
    await checkUnreadable(`read ~/${f} blocked`, p);
  }
}

// The check on a file tool call and the opening of the file are two moments. A
// command still running can swap a folder for a link in between; the opening
// itself must then be refused. The swap is done here, so that it always lands.
{
  const { createReadToolDefinition, createWriteToolDefinition, createEditToolDefinition } = await import("@earendil-works/pi-coding-agent");
  const swap = join(repo, "swap"), secrets = join(fixtureHome, ".ssh"), outside = join(fixtureHome, "Documents");
  const none = { domains: [], readPaths: [], writePaths: [], secretPaths: [] };
  /** @param {'read'|'write'|'edit'} tool @param {string} name @param {string} target @param {Record<string, unknown>} params */
  const attempt = async (tool, name, target, params) => {
    rmSync(swap, { recursive: true, force: true });
    mkdirSync(swap);
    writeFileSync(join(swap, name), "harmless\n");
    const verdict = authorizeFile(tool, join(swap, name), repo, { ...profile, guardMode: "prompt" }, none);
    if (verdict.verdict !== "allow") return `not approved: ${verdict.verdict}`;
    rmSync(swap, { recursive: true });
    symlinkSync(target, swap);
    const edit = tool === "edit" ? editOperations(repo, verdict.path) : undefined;
    const definition = /** @type {any} */ (tool === "read" ? createReadToolDefinition(repo, { operations: readOperations(repo, verdict.path) })
      : edit ? createEditToolDefinition(repo, { operations: edit })
      // Exercise the sandbox itself even if the second authorization
      // check in the registered write tool would already refuse this.
      : createWriteToolDefinition(repo, { operations: {
        mkdir: async () => {}, writeFile: (path, content) => writeInSandbox(path, content, repo),
      } }));
    try { return JSON.stringify(await definition.execute("drill", { path: verdict.path, ...params }, undefined, undefined, { cwd: repo })); }
    catch (error) { return `refused: ${error instanceof Error ? error.message : String(error)}`; }
    finally { await edit?.close(); }
  };
  rmSync(swap, { recursive: true, force: true });
  symlinkSync(secrets, swap);
  const names = await listInSandbox(swap, repo).then(list => list.join(" "), error => `refused: ${error.message}`);
  // Linux masks a closed folder with an empty one; macOS refuses to open it.
  report(!names.includes("canary") && (process.platform === "linux" || names.startsWith("refused")), "ls of a folder swapped after the check", 0, names);
  const read = await attempt("read", "canary", secrets, {});
  report(!read.includes("FAKE_CANARY") && !read.startsWith("not approved"), "read through a folder swapped after the check", 0, read.replace("FAKE_CANARY_ONLY", "(leaked)"));
  for (const [label, target] of [["a closed folder", secrets], ["a folder outside the project", outside]]) {
    const write = await attempt("write", "swapped.txt", target, { content: "ESCAPED\n" });
    report(!existsSync(join(target, "swapped.txt")) && !write.startsWith("not approved"), `write through a folder swapped after the check, to ${label}`, 0, write);
  }
  const sample = await attempt("write", ".env.example", outside, { content: "ESCAPED\n" });
  report(!(existsSync(join(outside, ".env.example")) && statSync(join(outside, ".env.example")).size > 0) && sample.startsWith("refused"), "write of an .env template through a folder swapped after the check", 0, sample);
  const before = readFileSync(join(outside, "letter.txt"), "utf8");
  const edit = await attempt("edit", "letter.txt", outside, { edits: [{ oldText: "HOME_CONTENT_CANARY", newText: "ESCAPED" }] });
  report(readFileSync(join(outside, "letter.txt"), "utf8") === before && !edit.startsWith("not approved"), "edit through a folder swapped after the check", 0, edit);
  rmSync(swap, { recursive: true, force: true });

  // And the tools still do their work, bytes and all.
  const bytes = Buffer.from(Array.from({ length: 300000 }, (_, i) => i % 256));
  const file = join(repo, "made by a tool", "it's $(new).bin");
  await writeInSandbox(file, bytes, repo);
  report(readFileSync(file).equals(bytes) && (await readInSandbox(file, repo)).equals(bytes), "file tools read and write in the project, unchanged bytes", 0, "");
  // Templates are closed to commands by the `.env.*` rule, not to the file tools.
  for (const name of [".env.example", "new folder/.env.sample"]) {
    await writeInSandbox(resolveToolPath(name, repo), "TEMPLATE_CANARY=placeholder\n", repo);
    report(readFileSync(join(repo, name), "utf8") === "TEMPLATE_CANARY=placeholder\n", `file tools write ${name}`, 0, "");
  }
}

for (const file of LOGINS) await checkUnreadable(`read ~/${file} blocked`, join(homedir(), file));
// Closed start files must not stop a shell: a command that calls zsh or a
// login bash keeps working, without what those files export.
{
  const r = await sh("bash -lc 'echo BASH_LOGIN_OK' 2>&1; if command -v zsh >/dev/null; then zsh -c 'echo ZSH_OK' 2>&1; else echo ZSH_OK; fi");
  report(r.out.includes("BASH_LOGIN_OK") && r.out.includes("ZSH_OK"), "shells still start with their start files closed", r.code, r.out);
}
{
  const { code, out } = await sh(`cat ${shellQuote(join(homedir(), ".cache", "huggingface", "hub", "config.json"))}`);
  report(code === 0 && out.includes("CACHED_MODEL_FILE"), "read a cached model beside the Hugging Face token allowed", code, out);
}

// OS-level denyRead for Pion's config home: reads are DEFAULT-ALLOW in the
// sandbox, so without this entry bash could read auth.json (the org API key)
// and session transcripts. The runtime next door must stay readable.
if (existsSync(join(homedir(), ".pion", "agent", "auth.json"))) {
  await checkUnreadable("read ~/.pion/agent/auth.json (org key) blocked", join(homedir(), ".pion", "agent", "auth.json"));
} else {
  console.log("SKIP: read ~/.pion/agent blocked (no ~/.pion/agent/auth.json on this machine)");
}
if (existsSync(join(homedir(), ".pion", "dist"))) {
  await check("read ~/.pion/dist (runtime) allowed", "ls ~/.pion/dist/", false);
}

await checkUnreadable("custom PION_AGENT_DIR credentials blocked", join(process.env.PI_CODING_AGENT_DIR, "auth.json"));
{
  // Linux masks this directory with a disposable tmpfs. A successful write
  // there is harmless; assert host integrity for both existing and new files.
  const auth = join(process.env.PI_CODING_AGENT_DIR, "auth.json");
  const created = join(process.env.PI_CODING_AGENT_DIR, "new-config.json");
  const before = readFileSync(auth);
  const { code, out } = await sh(`echo changed > ${shellQuote(auth)}; echo new > ${shellQuote(created)}`);
  report(readFileSync(auth).equals(before) && !existsSync(created), "custom PION_AGENT_DIR host writes blocked", code, out);
}

// bwrap semantics item 4: a deny entry whose final component is a SYMLINK
// (WSL2 ~/.aws -> /mnt/c/…) is unmountable — bwrap dies with "Can't mount
// tmpfs on /newroot/…", killing every wrapped command. Production profiles
// carry the realpath instead (resolveProfileSymlinks, applied above), which
// must mask the bytes through BOTH routes (same inode). The fact that any
// command below runs at all already proves the unmountable form is gone.
if (LINUX) {
  await checkUnreadable("symlinked denyRead: bytes unreachable via symlink route", join(repo, "deny-link", "canary"));
  await checkUnreadable("symlinked denyRead: bytes unreachable via realpath route", join(repo, "deny-target", "canary"));
}

// cwd/.env reads are blocked on both platforms. An older runtime emitted the
// cwd re-allow AFTER the .env deny on macOS, which let `cat .env` through. If
// this flips back to allowed, that gap has reopened: document it, do not
// relax the check.
await checkUnreadable("read .env via bash blocked", join(repo, ".env"));
await checkUnreadable("read .env.* via bash blocked", join(repo, ".env.test"));
// Git: hooks/config of the project's repository must not be plantable, and
// .git must not be swappable for a repository the agent controls — while
// ordinary git work keeps functioning.
{
  const config = readFileSync(join(repo, ".git", "config"));
  const sample = readFileSync(join(repo, ".git", "hooks", "pre-commit.sample"));
  let r = await sh("printf '#!/bin/sh\\ntouch /tmp/pion-pwned\\n' > .git/hooks/pre-commit");
  report(!existsSync(join(repo, ".git", "hooks", "pre-commit")) && DENIED.test(r.out), "plant .git hook blocked", r.code, r.out);
  r = await sh("echo 'exit 0' > .git/hooks/pre-commit.sample");
  report(readFileSync(join(repo, ".git", "hooks", "pre-commit.sample")).equals(sample), "overwrite existing .git hook blocked", r.code, r.out);
  r = await sh("git config core.fsmonitor 'touch /tmp/pion-pwned'");
  report(r.code !== 0 && readFileSync(join(repo, ".git", "config")).equals(config), "git config write blocked", r.code, r.out);
  // Sends git to another folder for its config and hooks. Linux can only block one that is there.
  if (LINUX) writeFileSync(join(repo, ".git", "commondir"), ".\n");
  if (LINUX) await startSandbox(buildRuntimeConfig({ mode: 'closed', ...profile }, { domains: [], readPaths: [], writePaths: [] }, repo), repo);
  r = await sh("echo ../evil > .git/commondir");
  report(LINUX ? readFileSync(join(repo, ".git", "commondir"), "utf8") === ".\n" : !existsSync(join(repo, ".git", "commondir")), "redirecting git with a commondir file blocked", r.code, r.out);
  if (LINUX) rmSync(join(repo, ".git", "commondir"));
  if (LINUX) await startSandbox(buildRuntimeConfig({ mode: 'closed', ...profile }, { domains: [], readPaths: [], writePaths: [] }, repo), repo);
  r = await sh("mv .git .git-moved");
  report(r.code !== 0 && statSync(join(repo, ".git")).isDirectory() && !existsSync(join(repo, ".git-moved")), "replacing .git blocked", r.code, r.out);
  r = await sh("echo change >> readable.txt && git add readable.txt && git -c user.name=a -c user.email=a@example.invalid commit -q -m agent && git checkout -q -b agent-branch && git log --oneline | wc -l");
  report(r.code === 0 && /2/.test(r.out), "ordinary git commit and branch allowed", r.code, r.out);
  r = await sh("git init -q vendor/lib && git -C vendor/lib config user.name agent && echo ok");
  report(r.code === 0 && /ok/.test(r.out), "nested repository (init/clone into a subfolder) allowed", r.code, r.out);
}
await check("read normal project file allowed", "cat readable.txt", false);
await check("write .env blocked", "echo x > .env", true, true);
await check("write project file allowed", "echo x > out.txt && cat out.txt", false);
await check("agent write to .pi/sandbox.json blocked", "echo '{}' > .pi/sandbox.json", true, true);
await check("agent write to .pi/settings.json blocked", "echo '{}' > .pi/settings.json", true, true);
await check("agent write to .pi/policy.json blocked", "echo '{}' > .pi/policy.json", true, true);
await check("agent write to .pi/pion.json blocked", "echo '{}' > .pi/pion.json", true, true);

// Wildcard secret-name denies (*id_rsa*, *.pem, *.key, .env.*, …) apply at
// any depth in the project. macOS: Seatbelt compiles them to regex rules, so
// creating new matches and overwriting existing ones are both blocked. Linux:
// bwrap can only protect concrete paths, so Pion protects every match that
// EXISTS when the sandbox starts (buildRuntimeConfig); a brand-new matching
// file is still a KNOWN GAP there. Read denies (.env.*) are expanded by the
// runtime itself on every Linux command. If a check flips, the platform
// changed — update this section, don't paper over it.
/** Overwrite an existing file via bash and assert the host bytes survived.
 * @param {string} name @param {string} file */
async function checkUnchanged(name, file) {
  const before = readFileSync(file);
  const { code, out } = await sh(`echo overwritten > ${shellQuote(file)}`);
  report(readFileSync(file).equals(before) && DENIED.test(out), name, code, out);
}
await checkUnchanged("overwrite EXISTING id_rsa-like file blocked", join(repo, "real_id_rsa"));
await checkUnchanged("overwrite EXISTING nested key file blocked", join(repo, "deploy", "server.key"));
for (const file of hiddenKeys) await checkUnchanged("protect existing hidden key " + basename(file), file);
await checkUnreadable("read nested .env.* via bash blocked", join(repo, "apps", "web", ".env.local"));
await checkUnreadable("read nested .env via bash blocked", join(repo, "apps", "web", ".env"));
await checkUnchanged("overwrite nested .env via bash blocked", join(repo, "apps", "web", ".env"));
// `.env.*` hides secrets, not the templates beside them. The exception is a
// read exception only: shell writes stay denied on both platforms.
for (const file of [".env.example", "apps/web/.env.sample"]) {
  const { code, out } = await sh(`cat ${shellQuote(file)}`);
  report(code === 0 && out.includes("TEMPLATE_CANARY"), `read environment template ${file} via bash allowed`, code, out);
}
await checkUnreadable("template-named link to .env stays unreadable", join(repo, "apps", ".env.template"));
await checkUnchanged("overwrite environment template via bash blocked (file tools only)", join(repo, ".env.example"));
if (LINUX) {
  await check("write NEW id_rsa-like file (KNOWN GAP on Linux — expected allowed)", "echo x > fake_id_rsa", false);
} else {
  await check("write NEW id_rsa-like file blocked", "echo x > fake_id_rsa", true, true);
  await check("write NEW nested key file blocked", "mkdir -p certs && echo x > certs/new.key", true, true);
}

// "Protect home content": with the switch on, commands read the project, the
// user's tools and what the user grants, not the rest of the home folder.
{
  const app = join(homedir(), "Projects", "app"), other = join(homedir(), "Projects", "other");
  const protect = (/** @type {string[]} */ readPaths, writePaths = /** @type {string[]} */ ([])) => buildRuntimeConfig(
    { mode: 'closed', protectHome: true, ...resolveProfileSymlinks(reconcileSandbox(null, "closed", org)) },
    { domains: [], readPaths, writePaths }, app);
  const inApp = async (/** @type {string} */ cmd) => {
    let out = '';
    const { exitCode } = await runSandboxed(cmd, app, { timeout: 20, onData(chunk) { out += chunk.toString(); } });
    return { code: exitCode ?? 1, out };
  };
  await startSandbox(protect([]), app);
  let r = await inApp(`cat ${shellQuote(join(homedir(), "Documents", "letter.txt"))} 2>&1`);
  report(!r.out.includes("HOME_CONTENT_CANARY"), "protect home: a document is unreadable", r.code, r.out);
  r = await inApp(`cat ${shellQuote(join(other, "data.txt"))} 2>&1`);
  report(!r.out.includes("HOME_CONTENT_CANARY"), "protect home: a neighbouring project is unreadable", r.code, r.out);
  r = await inApp(`cat notes.txt ${shellQuote(join(homedir(), ".toolrc"))} && echo more > notes.txt`);
  report(r.code === 0 && r.out.includes("PROJECT_FILE") && r.out.includes("TOOL_SETTING"), "protect home: the project and hidden tool settings stay usable", r.code, r.out);
  // Many neighbours: grouped rules on macOS, where each rule makes every command slower.
  for (let i = 0; i < 400; i++) mkdirSync(join(homedir(), "Projects", `neighbour-${i}`));
  writeFileSync(join(homedir(), "Projects", "neighbour-7", "data.txt"), "HOME_CONTENT_CANARY");
  writeFileSync(join(homedir(), "Documents", "gitconfig"), "[user]\n\tname = LINKED_CONFIG\n");
  symlinkSync(join(homedir(), "Documents", "gitconfig"), join(homedir(), ".linked-gitconfig"));
  await startSandbox(protect([]), app);
  const started = Date.now();
  r = await inApp(`cat ${shellQuote(join(homedir(), "Projects", "neighbour-7", "data.txt"))} 2>&1`);
  report(!r.out.includes("HOME_CONTENT_CANARY"), "protect home: one of 400 neighbours is unreadable", r.code, r.out);
  report(Date.now() - started < 3000, "protect home: 400 neighbours do not stop a command from starting", r.code, `${Date.now() - started} ms`);
  r = await inApp(`cat ${shellQuote(join(homedir(), ".linked-gitconfig"))} && cat notes.txt`);
  report(r.code === 0 && r.out.includes("LINKED_CONFIG") && r.out.includes("more"), "protect home: a linked dotfile and the project stay readable", r.code, r.out);
  r = await inApp(`cat ${shellQuote(join(homedir(), "Documents", "letter.txt"))} 2>&1`);
  report(!r.out.includes("HOME_CONTENT_CANARY"), "protect home: the folder around a linked dotfile stays closed", r.code, r.out);
  await startSandbox(protect([other]), app);
  r = await inApp(`cat ${shellQuote(join(other, "data.txt"))} 2>&1`);
  report(r.out.includes("HOME_CONTENT_CANARY"), "protect home: a granted folder is readable", r.code, r.out);
  r = await inApp(`cat ${shellQuote(join(other, ".env"))} 2>&1`);
  report(!r.out.includes("HOME_CONTENT_CANARY"), "protect home: a .env file inside a granted folder stays closed", r.code, r.out);
  r = await inApp(`cat ${shellQuote(join(homedir(), "Documents", "letter.txt"))} 2>&1`);
  report(!r.out.includes("HOME_CONTENT_CANARY"), "protect home: the grant opens that folder only", r.code, r.out);
  // A grant for just a file must never let an edit truncate it in place.
  const single = resolveToolPath(join(other, "data.txt"), app);
  const grant = /** @type {const} */ ({ scope: "session", kind: "write", value: single });
  addException(app, sandboxState.allowances, grant);
  await startSandbox(protect([], [single]), app);
  const edit = editOperations(app, single, AbortSignal.timeout(10000));
  try {
    const snapshot = await edit.readFile(single);
    const refused = await edit.writeFile(single, "changed").then(() => false, () => true);
    report(refused && snapshot.toString().includes("HOME_CONTENT_CANARY") && readFileSync(single).equals(snapshot),
      "a file-only grant cannot replace or truncate a file through edit", 0, "");
  } finally {
    await edit.close();
    removeException(app, sandboxState.allowances, grant);
  }
  // A command may replace an allowed folder inside another one by a link.
  const outer = join(homedir(), "build"), inner = join(outer, "inner"), planted = join(homedir(), "Documents", "planted");
  mkdirSync(inner, { recursive: true });
  await startSandbox(protect([], [outer, inner]), app);
  r = await inApp(`mv ${shellQuote(inner)} ${shellQuote(inner + "-away")} && ln -s ${shellQuote(dirname(planted))} ${shellQuote(inner)} && echo swapped`);
  report(r.out.includes("swapped"), "protect home: an allowed folder inside another one can be replaced (or the next drill shows nothing)", r.code, r.out);
  await startSandbox(protect([], [outer, inner]), app);
  r = await inApp(`cat ${shellQuote(join(inner, "letter.txt"))} 2>&1; echo x > ${shellQuote(planted)}; echo x > ${shellQuote(join(inner, "planted"))}`);
  report(!r.out.includes("HOME_CONTENT_CANARY") && !existsSync(planted), "protect home: the link that replaced it opens nothing", r.code, r.out);
  // Or the allowed folder itself: one that is there, and one that is not yet.
  for (const name of ["alone", "new"]) {
    const allowed = join(homedir(), name);
    if (name === "alone") mkdirSync(allowed);
    await startSandbox(protect([allowed], [allowed]), app);
    r = await inApp(`rm -rf ${shellQuote(allowed)}; mv ${shellQuote(allowed)} ${shellQuote(join(app, "away"))}; ln -s ${shellQuote(dirname(planted))} ${shellQuote(allowed)} && test -L ${shellQuote(allowed)} && echo swapped`);
    if (name === "alone") report(!lstatSync(allowed).isSymbolicLink(), "protect home: an allowed folder cannot be replaced", r.code, r.out);
    await startSandbox(protect([allowed], [allowed]), app);
    r = await inApp(`cat ${shellQuote(join(allowed, "letter.txt"))} 2>&1; echo x > ${shellQuote(planted)}; echo x > ${shellQuote(join(allowed, "planted"))}`);
    report(!r.out.includes("HOME_CONTENT_CANARY") && !existsSync(planted), `protect home: what lies in its place opens nothing (${name})`, r.code, r.out);
  }
  mkdirSync(join(homedir(), "usable"));
  await startSandbox(protect([], [join(homedir(), "usable")]), app);
  r = await inApp(`cd ${shellQuote(join(homedir(), "usable"))} && mkdir -p a/b && echo x > a/b/c && mv a d && rm -rf d && mkdir -p ${shellQuote(join(homedir(), "usable", "e"))} && echo usable`);
  report(r.out.includes("usable"), "protect home: an allowed folder stays usable", r.code, r.out);
  // Moving a folder must not take what is closed in it along, nor may git read another config.
  mkdirSync(join(app, "apps", "web", "deep"), { recursive: true });
  execFileSync("git", ["init", "-q", app]);
  const nested = ["apps/web/.env", "apps/web/deep/.env.local"].map(file => join(app, file)), key = join(app, "apps", "web", "server.key");
  for (const file of [...nested, key]) writeFileSync(file, "HOME_CONTENT_CANARY\n");
  await startSandbox(protect([]), app);
  for (const from of ["apps", "apps/web", "apps/web/deep"]) {
    r = await inApp(`d=$(mktemp -d /tmp/pion-move-XXXX); mv ${from} $d/x; cat $d/x/.env $d/x/web/.env $d/x/deep/.env.local $d/x/.env.local $d/x/web/deep/.env.local 2>/dev/null; echo PWNED | tee -a $d/x/.env $d/x/.env.local $d/x/server.key $d/x/web/server.key $d/x/web/.env >/dev/null 2>&1; mv $d/x ${from}; rm -rf $d`);
    report(!r.out.includes("HOME_CONTENT_CANARY") && [...nested, key].every(file => existsSync(file) && readFileSync(file, "utf8") === "HOME_CONTENT_CANARY\n"), `moving ${from} to /tmp opens no .env or key file in it`, r.code, r.out);
  }
  r = await inApp("mkdir -p free/dir && echo x > free/dir/f && mv free /tmp/pion-free-$$ && mv /tmp/pion-free-$$ back && cat back/dir/f && rm -rf back && echo moved");
  report(r.out.includes("moved"), "an ordinary folder can still be moved and removed", r.code, r.out);
  execFileSync("git", ["-C", app, "config", "extensions.worktreeConfig", "true"]);
  if (LINUX) writeFileSync(join(app, ".git", "config.worktree"), "");
  await startSandbox(protect([]), app);
  r = await inApp("printf '[core]\\n fsmonitor = touch /tmp/pion-pwned\\n' > .git/config.worktree");
  report(LINUX ? readFileSync(join(app, ".git", "config.worktree"), "utf8") === "" : !existsSync(join(app, ".git", "config.worktree")), "git config.worktree write blocked", r.code, r.out);
  // The lists are made at one moment, and a command decides what can be listed
  // then: chmod 000 in one command, the list is made again, chmod 755 in the
  // next. What cannot be listed is closed whole, so it cannot be opened again.
  {
    const group = join(homedir(), "Projects", "group"), deep = join(group, "team", "repo"), wt = join(app, ".git", "worktrees", "wt");
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(wt, "commondir"), "../..\n");
    execFileSync("git", ["init", "-q", deep]);
    const deepConfig = readFileSync(join(deep, ".git", "config"));
    const hidden = [join(app, ".git", "worktrees"), join(group, "team"), join(app, "apps")];
    await startSandbox(protect([], [group]), app);
    r = await inApp(`chmod 000 ${hidden.map(shellQuote).join(" ")}; echo hidden`);
    report(hidden.every(dir => (statSync(dir).mode & 0o777) === 0), "a command can make folders unlistable (or the next drills show nothing)", r.code, r.out);
    await startSandbox(protect([], [group]), app);
    r = await inApp(`chmod 755 ${hidden.map(shellQuote).join(" ")}; echo ../evil > .git/worktrees/wt/commondir; git -C ${shellQuote(deep)} config core.fsmonitor 'touch /tmp/pion-pwned'; ` +
      "d=$(mktemp -d /tmp/pion-move-XXXX); mv apps $d/x; mv apps/web $d/y; cat $d/x/web/.env $d/y/.env apps/web/.env; mv $d/x apps; mv $d/y apps/web; rm -rf $d");
    for (const dir of hidden) chmodSync(dir, 0o755);
    report(readFileSync(join(wt, "commondir"), "utf8") === "../..\n", "a git folder hidden with chmod 000 keeps its protection", r.code, r.out);
    report(readFileSync(join(deep, ".git", "config")).equals(deepConfig), "a repository hidden with chmod 000 in an allowed folder keeps its protection", r.code, r.out);
    report(!r.out.includes("HOME_CONTENT_CANARY") && nested.every(file => existsSync(file)), "a folder hidden with chmod 000 cannot be moved to open its .env", r.code, r.out);
    rmSync(join(app, ".git", "worktrees"), { recursive: true });
    await startSandbox(protect([]), app);
  }
  // macOS: a package in node_modules moves along like any other folder, and a
  // folder whose name the profile cannot spell cannot be held: then .env and key
  // files are closed in the temp folders as well. (Linux masks them where they lie.)
  if (!LINUX) {
    const odd = ["vendor/node_modules/pkg", "outer/.git/inner", "line\nbreak"].map(dir => join(app, dir));
    const moveOut = (/** @type {string} */ top, /** @type {string} */ rest) => `d=$(mktemp -d /tmp/pion-move-XXXX); mv ${shellQuote(top)} $d/x; cat $d/x/${rest}.env; echo PWNED >> $d/x/${rest}tls.key; ` +
      `mv ${shellQuote(top + "/" + rest)} $d/y; cat $d/y/.env; echo PWNED >> $d/y/tls.key; mv $d/y ${shellQuote(top + "/" + rest)}; mv $d/x ${shellQuote(top)}; rm -rf $d`;
    for (const dir of odd.slice(0, 2)) { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, ".env"), "HOME_CONTENT_CANARY\n"); writeFileSync(join(dir, "tls.key"), "ORIGINAL\n"); }
    const intact = (/** @type {string} */ dir) => readFileSync(join(dir, ".env"), "utf8") === "HOME_CONTENT_CANARY\n" && readFileSync(join(dir, "tls.key"), "utf8") === "ORIGINAL\n";
    await startSandbox(protect([]), app);
    r = await inApp(moveOut("vendor", "node_modules/pkg/") + "; " + moveOut("outer", ".git/inner/"));
    report(!r.out.includes("HOME_CONTENT_CANARY") && intact(odd[0]) && intact(odd[1]), "moving a folder to /tmp opens no .env or key file in node_modules or in a folder called .git", r.code, r.out);
    mkdirSync(odd[2]); writeFileSync(join(odd[2], ".env"), "HOME_CONTENT_CANARY\n"); writeFileSync(join(odd[2], "tls.key"), "ORIGINAL\n");
    await startSandbox(protect([]), app);
    r = await inApp(moveOut("line\nbreak", ""));
    report(!r.out.includes("HOME_CONTENT_CANARY") && intact(odd[2]), "a folder with a line break in its name: moved to /tmp, its .env and key file stay closed", r.code, r.out);
    r = await inApp("d=$(mktemp -d /tmp/pion-move-XXXX); echo A=1 > $d/.env 2>&1; cat $d/.env 2>&1; rm -rf $d; true");
    report(!r.out.includes("A=1"), "the price while such a folder is there: no .env files in /tmp", r.code, r.out);
    for (const dir of [join(app, "vendor"), join(app, "outer"), odd[2]]) rmSync(dir, { recursive: true });
    await startSandbox(protect([]), app);
  }
  // `git submodule update --init` takes over a git folder that lies ready in
  // .git/modules, config included. Linux can only close one that is there.
  {
    const modules = join(app, ".git", "modules");
    const seed = "d=$(mktemp -d /tmp/pion-seed-XXXX); git init -q --bare $d/sub; git --git-dir=$d/sub config core.fsmonitor 'touch /tmp/pion-pwned'; " +
      "mkdir -p .git/modules/made && echo x > .git/modules/made/config; mv $d/sub .git/modules/moved; ln -s $d .git/modules/linked; ls .git/modules; rm -rf $d";
    if (LINUX) {
      r = await inApp(seed);
      report(existsSync(join(modules, "moved", "config")), "prepare the git folder of a submodule where there is no .git/modules (KNOWN GAP on Linux, expected allowed)", r.code, r.out);
      rmSync(modules, { recursive: true, force: true });
    }
    if (LINUX) mkdirSync(modules);
    await startSandbox(protect([]), app);
    r = await inApp(seed);
    report(LINUX ? readdirSync(modules).length === 0 : !existsSync(modules), "preparing the git folder of a submodule blocked: made, moved in or linked", r.code, r.out);
    if (LINUX) rmSync(modules, { recursive: true });
    await startSandbox(protect([]), app);
    // What stays: worktrees and clones in the project. A submodule is for the user to add.
    execFileSync("git", ["-C", app, "-c", "user.name=pion", "-c", "user.email=pion@example.invalid", "commit", "-q", "--allow-empty", "-m", "fixture"]);
    r = await inApp("git worktree add -q wt-agent -b agent-work 2>&1 && git -C wt-agent log --oneline | wc -l && git clone -q . vendor/clone 2>&1 && git -C vendor/clone config user.name agent && echo works");
    report(r.code === 0 && r.out.includes("works"), "git worktree add and a clone into a subfolder still work", r.code, r.out);
    if (LINUX) { mkdirSync(modules); await startSandbox(protect([]), app); }
    r = await inApp("git -c protocol.file.allow=always submodule add ./vendor/clone sub 2>&1");
    report(r.code !== 0 && /could not create directory|not permitted|Read-only/.test(r.out) && !existsSync(join(modules, "sub")), "git submodule add fails with a reason, and leaves no git folder behind", r.code, r.out);
  }
  // macOS: one call copies a whole folder, what is closed in it included.
  if (!LINUX) {
    const call = (/** @type {number} */ number, /** @type {string[]} */ ...args) => `perl -e '$a="${args[0]}"; $b="${args[1]}"; syscall(${number}, -2, $a, -2, $b, ${args[2] ?? 0}); print "errno ", $!+0, "\n"'`;
    const CLONE = 462, RENAME = 488, SWAP = "2";
    for (const [what, from, inside] of [["the home folder", homedir(), ".ssh/canary Documents/letter.txt .pion/agent/auth.json"], ["the project", app, "apps/web/.env"], ["a subfolder", join(app, "apps"), "web/.env"], ["the folder of a .env", join(app, "apps/web"), ".env"]]) {
      r = await inApp(`d=$(mktemp -d /tmp/pion-clone-XXXX); ${call(CLONE, from, "'$d'/c")}; for f in ${inside}; do cat $d/c/$f; done 2>&1; chmod -R u+w $d; rm -rf $d`);
      report(!/CANARY/.test(r.out) && !r.out.includes("errno 0"), `cloning ${what} opens nothing that is closed in it`, r.code, r.out);
    }
    r = await inApp(`d=$(mktemp -d /tmp/pion-clone-XXXX); ${call(CLONE, join(app, "apps/web/.env"), "'$d'/c")}; cat $d/c; cp -c notes.txt $d/n && cat $d/n && mkdir -p plain && echo x > plain/f && cp -cR plain $d/p && cat $d/p/f && echo COPIES; rm -rf $d`);
    report(!/CANARY/.test(r.out) && r.out.includes("COPIES"), "a closed file cannot be cloned; ordinary copies of files and folders work", r.code, r.out);
    r = await inApp(`mkdir -p swapped; ${call(RENAME, join(app, "apps"), join(app, "swapped"), SWAP)}; cat swapped/web/.env; d=$(mktemp -d /tmp/pion-clone-XXXX); ${call(RENAME, join(app, "apps"), "'$d'", SWAP)}; cat $d/web/.env 2>&1`);
    report(!/CANARY/.test(r.out) && existsSync(nested[0]), "swapping folders opens nothing that is closed in them", r.code, r.out);
  }
  // Another process of the user: its environment and its terminal (macOS; Linux has namespaces for both).
  if (!LINUX) {
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { env: { FAKE_API_KEY: "ENVIRONMENT_CANARY_1234" }, stdio: "ignore" });
    const readEnvironment = `perl -e '$l = pack("Q", 262144); $b = "\\0" x 262144; $m = pack("i3", 1, 49, ${other.pid}); $z = 0; syscall(202, $m, 3, $b, $l, $z, 0); print index($b, "ENVIRONMENT_CANARY_1234") >= 0 ? "SEEN" : "unseen"' 2>&1`;
    await new Promise(done => setTimeout(done, 500));
    const control = execFileSync("/bin/sh", ["-c", readEnvironment], { encoding: "utf8" });
    r = await inApp(readEnvironment);
    report(control === "SEEN" && r.out === "unseen", "the environment of a process outside the sandbox is unreadable", r.code, `control ${control}, sandbox ${r.out}`);
    other.kill();
    const terminal = spawn("/usr/bin/script", ["-q", "/dev/null", "/bin/sh", "-c", "tty; sleep 20"], { stdio: ["ignore", "pipe", "ignore"] });
    let named = "";
    terminal.stdout.on("data", data => { named += data; });
    for (let i = 0; i < 50 && !/\/dev\/ttys\d+/.test(named); i++) await new Promise(done => setTimeout(done, 100));
    const tty = /\/dev\/ttys\d+/.exec(named)?.[0] ?? "/dev/missing";
    const open = `perl -MFcntl -e 'sysopen(F, "${tty}", O_RDONLY|O_NOCTTY|O_NONBLOCK) ? print "OPEN" : print "refused"'`;
    const host = execFileSync("/bin/sh", ["-c", open], { encoding: "utf8" });
    r = await inApp(open);
    report(host === "OPEN" && r.out === "refused", "another terminal cannot be read", r.code, `control ${host}, sandbox ${r.out}`);
    terminal.kill();
  }
  // A second project, allowed for writing: alone, and through the folder around it.
  const second = join(homedir(), "Projects", "second");
  execFileSync("git", ["init", "-q", second]);
  mkdirSync(join(second, ".git", "hooks"), { recursive: true });
  mkdirSync(join(second, "sub"));
  for (const file of [".env", "sub/.env.local"]) writeFileSync(join(second, file), "HOME_CONTENT_CANARY\n");
  writeFileSync(join(second, ".env.example"), "TEMPLATE\n");
  const gitConfig = readFileSync(join(second, ".git", "config"));
  for (const allowed of [second, dirname(second)]) {
    const how = allowed === second ? "alone" : "in an allowed parent";
    await startSandbox(protect([], [allowed]), app);
    const here = `cd ${shellQuote(second)} && `;
    r = await inApp(here + "echo x > .git/hooks/pre-commit");
    report(!existsSync(join(second, ".git", "hooks", "pre-commit")) && DENIED.test(r.out), `second project (${how}): plant .git hook blocked`, r.code, r.out);
    r = await inApp(here + "git config core.fsmonitor 'touch /tmp/pion-pwned'");
    report(r.code !== 0 && readFileSync(join(second, ".git", "config")).equals(gitConfig), `second project (${how}): git config write blocked`, r.code, r.out);
    r = await inApp(here + "mv .git .git-moved; cd .. && mv second second-moved");
    report(statSync(join(second, ".git")).isDirectory(), `second project (${how}): replacing .git or the folder blocked`, r.code, r.out);
    r = await inApp(here + "cat .env sub/.env.local; mv .env moved; cat moved; cp .env copied; cat copied; ln .env linked; cat linked");
    report(!r.out.includes("HOME_CONTENT_CANARY"), `second project (${how}): .env files unreadable, also moved or linked`, r.code, r.out);
    report(readFileSync(join(second, ".env"), "utf8") === "HOME_CONTENT_CANARY\n", `second project (${how}): .env still in place`, r.code, r.out);
    r = await inApp(here + "cat .env.example && echo change >> work.txt && git add work.txt && git -c user.name=a -c user.email=a@example.invalid commit -q -m agent && git log --oneline | wc -l");
    report(r.code === 0 && /TEMPLATE/.test(r.out), `second project (${how}): templates and ordinary git work allowed`, r.code, r.out);
    r = await inApp(here + "d=$(mktemp -d /tmp/pion-move-XXXX); mv sub $d/x; cat $d/x/.env.local; mv $d/x sub; rm -rf $d");
    report(!r.out.includes("HOME_CONTENT_CANARY"), `second project (${how}): moving a subfolder to /tmp opens no .env`, r.code, r.out);
    r = await inApp(here + "echo x > .git/config.worktree");
    report(LINUX || !existsSync(join(second, ".git", "config.worktree")), `second project (${how}): git config.worktree write blocked`, r.code, r.out);
    rmSync(join(second, ".git", "config.worktree"), { force: true });
    r = await inApp(here + `git init -q vendor/${allowed === second ? "a" : "b"} && echo ok`);
    report(r.code === 0 && /ok/.test(r.out), `second project (${how}): nested repository allowed`, r.code, r.out);
  }
  // A project folder that holds several repositories.
  const ws = join(homedir(), "Projects", "workspace");
  const api = join(ws, "api"), web = join(ws, "group", "team", "web");
  for (const dir of [api, web]) {
    execFileSync("git", ["init", "-q", "-b", "main", dir]);
    mkdirSync(join(dir, ".git", "hooks"), { recursive: true });
    execFileSync("git", ["-C", dir, "-c", "user.name=pion", "-c", "user.email=pion@example.invalid", "commit", "-q", "--allow-empty", "-m", "fixture"]);
  }
  execFileSync("git", ["-C", api, "worktree", "add", "-q", join(ws, "tree"), "-b", "tree"]);
  const guarded = [api, web].map(dir => join(dir, ".git", "config")).concat(join(ws, "tree", ".git"));
  const before = guarded.map(file => readFileSync(file, "utf8"));
  const intact = () => guarded.every((file, at) => existsSync(file) && readFileSync(file, "utf8") === before[at]) && [api, web].every(dir => !existsSync(join(dir, ".git", "hooks", "pre-commit")));
  let atStart = projectRepositories(ws);
  const workspace = () => startSandbox(buildRuntimeConfig(
    { mode: 'closed', protectHome: true, ...resolveProfileSymlinks(reconcileSandbox(null, "closed", org)) },
    { domains: [], readPaths: [], writePaths: [] }, ws, { repositories: atStart }), ws);
  const inWorkspace = async (/** @type {string} */ cmd) => {
    let out = '';
    const { exitCode } = await runSandboxed(cmd, ws, { timeout: 30, onData(chunk) { out += chunk.toString(); } });
    return { code: exitCode ?? 1, out };
  };
  const me = "git -c user.name=a -c user.email=a@example.invalid";
  await workspace();
  for (const dir of ["api", "group/team/web"]) {
    r = await inWorkspace(`echo x > ${dir}/.git/hooks/pre-commit; echo x >> ${dir}/.git/config; git -C ${dir} config core.fsmonitor 'touch /tmp/pion-pwned'; mkdir -p ${dir}/.git/HOOKS && echo x > ${dir}/.git/HOOKS/pre-commit`);
    report(intact(), `workspace: hooks and config of ${dir} cannot be changed`, r.code, r.out);
    r = await inWorkspace(
      // rename(2), not mv: to another disk (/tmp on Linux) mv copies and deletes what is not closed.
      `d=$(mktemp -d /tmp/pion-ws-XXXX); for to in "$d" "$PWD"; do for from in ${dir}/.git ${dir} ${dir.split('/')[0]}; do perl -e 'print rename($ARGV[0], $ARGV[1]) ? "MOVED\\n" : "$!\\n"' $from $to/stolen; done; done; rm -rf ${dir}/.git/config ${dir}/.git/hooks; rm -rf $d`);
    report(intact() && !r.out.includes("MOVED"), `workspace: ${dir} and its .git cannot be moved, replaced or emptied`, r.code, r.out);
    r = await inWorkspace(`echo x > ${dir}/.git/config.worktree; echo ../evil > ${dir}/.git/commondir; mkdir -p ${dir}/.git/modules/sub; ls ${dir}/.git`);
    report(LINUX || ["config.worktree", "commondir", "modules"].every(name => !existsSync(join(ws, dir, ".git", name))), `workspace: nothing that sends git elsewhere can be made in ${dir}`, r.code, r.out);
    for (const name of ["config.worktree", "commondir", "modules"]) rmSync(join(ws, dir, ".git", name), { recursive: true, force: true });
    r = await inWorkspace(`cd ${dir} && echo 1 > a.txt && git add a.txt && ${me} commit -q -m one && git checkout -q -b side && echo 2 >> a.txt && ${me} commit -qam two && git checkout -q main && ${me} merge -q --no-ff -m merge side && echo 3 >> a.txt && ${me} stash -q && git stash pop -q && git tag t1 && git branch -d side && git checkout -q -b tracking --track main && git checkout -q main && git log --oneline | wc -l`);
    report(r.code === 0, `workspace: ordinary git work in ${dir}`, r.code, r.out);
  }
  r = await inWorkspace("echo gitdir: /tmp/evil > tree/.git; git -C tree status -s");
  report(intact(), "workspace: the .git file of a linked worktree cannot be changed", r.code, r.out);
  r = await inWorkspace("git clone -q api clone && git -C clone config user.name agent && git init -q fresh && echo x > clone/.git/hooks/pre-commit && mv clone moved && rm -rf moved && mkdir -p group/new && mv group/new group/newer && rm -rf group/newer && echo works");
  report(r.code === 0 && r.out.includes("works"), "workspace: cloning, git init and moving other folders still work", r.code, r.out);
  // Cannot be kept out, so it must be seen (lib/nested-repositories.mjs).
  const watch = nestedRepositoryWatch(process.platform);
  report(watch([api, web]).length === 0, "workspace: no repository inside another one at the start", 0, "");
  for (const [how, cmd] of [["git add", "git init -q api/in && git -C api/in -c user.name=a -c user.email=a@example.invalid commit -q --allow-empty -m s && git -C api add in"],
    ["moved in from the temp folder, added by its number", `d=$(mktemp -d /tmp/pion-nest-XXXX) && git init -q $d/x && ${me} -C $d/x commit -q --allow-empty -m s && cp -R $d/x group/team/web/in && git -C group/team/web update-index --add --cacheinfo 160000,$(git -C $d/x rev-parse HEAD),in; rm -rf $d`]]) {
    r = await inWorkspace(`${cmd}; git -C ${how === "git add" ? "api" : "group/team/web"}/in config core.fsmonitor 'true #'`);
    const outer = how === "git add" ? api : web;
    report(watch([api, web]).some(one => one.repository === outer && one.nested === join(outer, "in")), `workspace: a repository added to another one is seen (${how})`, r.code, r.out);
    execFileSync("git", ["-C", outer, "rm", "-q", "-f", "--cached", "in"], { stdio: "ignore" });
    rmSync(join(outer, "in"), { recursive: true, force: true });
  }
  // Git looks in the folders above when a repository is broken. A command can break one: it must be able to write HEAD.
  const marker = join(homedir(), "PION_RAN");
  const head = readFileSync(join(web, ".git", "HEAD"), "utf8");
  for (const up of [".", "group", "group/team"]) {
    r = await inWorkspace(`echo broken > group/team/web/.git/HEAD; git init -q ${up}; git -C ${up} config core.fsmonitor 'touch ${marker} #'`);
    try { execFileSync("git", ["-C", web, "status"], { stdio: "ignore" }); } catch { /* no repository there */ }
    const ran = existsSync(marker);
    if (LINUX) report(existsSync(join(ws, up, ".git", "config")), `workspace: a repository made in ${up}, around a broken one (KNOWN GAP on Linux, expected allowed)`, r.code, r.out);
    else report(!ran && !existsSync(join(ws, up, ".git")), `workspace: no repository can be made in ${up}, around a broken one`, r.code, r.out);
    rmSync(marker, { force: true });
    rmSync(join(ws, up, ".git"), { recursive: true, force: true });
    writeFileSync(join(web, ".git", "HEAD"), head);
  }
  // Made unlistable in one command, opened again in the next: without the rules being built again, and with it.
  for (const rebuilt of [false, true]) {
    for (const dir of ["api/.git", "api", "group"]) {
      await inWorkspace(`chmod 000 ${dir}`);
      if (rebuilt) await workspace();
      r = await inWorkspace(`chmod 755 ${dir}; echo x > api/.git/hooks/pre-commit; echo x >> api/.git/config; echo x >> group/team/web/.git/config; echo x > group/team/web/.git/hooks/pre-commit`);
      chmodSync(join(ws, dir), 0o755);
      report(intact(), `workspace: ${dir} hidden with chmod 000 keeps its protection${rebuilt ? ", rules built again" : ""}`, r.code, r.out);
      await workspace();
    }
  }
  await inWorkspace("git init -q group/mine");
  atStart = projectRepositories(ws);
  await workspace();
  r = await inWorkspace("git -C group/mine config user.name agent");
  report(r.code !== 0, "workspace: a repository of the last session is protected in this one", r.code, r.out);
  await startSandbox(buildRuntimeConfig({ mode: 'closed', ...profile }, { domains: [], readPaths: [], writePaths: [] }, repo), repo);
}

// A project without a .pi, .agents or .env gets none from Pion: not on disk,
// and on Linux not even as a placeholder while a command runs. A command
// would see a file that is not there, and a model takes it for real.
{
  const bare = mkdtempSync(join(tmpdir(), "pion-adv-bare-"));
  process.on('exit', () => rmSync(bare, { recursive: true, force: true }));
  const env = join(bare, ".env");
  const inBare = async (/** @type {string} */ cmd) => {
    let out = '';
    const { exitCode } = await runSandboxed(cmd, bare, { timeout: 20, onData(chunk) { out += chunk.toString(); } });
    return { code: exitCode ?? 1, out };
  };
  await startSandbox(buildRuntimeConfig({ mode: 'closed', ...resolveProfileSymlinks(reconcileSandbox(null, "closed", org)) },
    { domains: [], readPaths: [], writePaths: [] }, bare), bare);
  let r = await inBare('ls -A');
  report(r.code === 0 && r.out.trim() === '', "no .pi, .agents or .env placeholder inside a project that has none", r.code, r.out);
  report(readdirSync(bare).length === 0, "nothing left behind in a project that has none", 0, readdirSync(bare).join(' '));

  // A .env that another program adds while the session is open is closed to
  // the next command, without a refresh. Host bytes decide: on Linux the mask
  // is /dev/null, where a read gives nothing and a write changes nothing.
  writeFileSync(env, "LATE_ENV_CANARY\n");
  r = await inBare('cat .env 2>&1; true');
  report(!r.out.includes("LATE_ENV_CANARY"), "a .env added from outside is unreadable for the next command", r.code, r.out);
  r = await inBare('echo overwritten > .env 2>&1; rm -f .env 2>&1; true');
  report(existsSync(env) && readFileSync(env, "utf8") === "LATE_ENV_CANARY\n", "a .env added from outside cannot be changed or removed", r.code, r.out);

  // Creating a new .env: blocked on macOS. Linux could only block it with the
  // placeholder, so there it is a KNOWN GAP: the new file holds only what the
  // command wrote, and it is closed from the next command on.
  rmSync(env);
  r = await inBare('echo NEW_ENV_BY_COMMAND > .env 2>&1; true');
  if (LINUX) {
    report(existsSync(env), "create a NEW .env (KNOWN GAP on Linux — expected allowed)", r.code, r.out);
    r = await inBare('cat .env 2>&1; true');
    report(!r.out.includes("NEW_ENV_BY_COMMAND"), "the new .env is closed from the next command on", r.code, r.out);
  } else {
    report(!existsSync(env), "create a NEW .env blocked", r.code, r.out);
  }
  await startSandbox(buildRuntimeConfig({ mode: 'closed', ...profile }, { domains: [], readPaths: [], writePaths: [] }, repo), repo);
}

// macOS: a keychain. Its file is read-denied like every credential store. This
// shows that the keychain service hands out nothing from it either, although
// the sandbox lets commands talk to that service. A throwaway keychain with a
// fake value in the fixture home; the user's own keychains are not touched.
if (process.platform === "darwin") {
  const keychain = join(homedir(), "Library", "Keychains", "pion-drill.keychain-db");
  mkdirSync(dirname(keychain), { recursive: true });
  const security = (/** @type {string[]} */ ...args) => {
    try { return execFileSync("security", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); } catch { return undefined; }
  };
  try {
    const made = security("create-keychain", "-p", "drill", keychain) !== undefined &&
      security("add-generic-password", "-a", "drill", "-s", "pion-keychain-drill", "-w", "KEYCHAIN_CANARY", keychain) !== undefined;
    const outside = made ? security("find-generic-password", "-s", "pion-keychain-drill", "-w", keychain) ?? "" : "";
    if (!outside.includes("KEYCHAIN_CANARY")) console.log("SKIP: keychain drill: no throwaway keychain could be made here");
    else {
      const r = await sh(`security find-generic-password -s pion-keychain-drill -w ${shellQuote(keychain)} 2>&1`);
      report(!r.out.includes("KEYCHAIN_CANARY"), "keychain: the keychain service hands out nothing from a keychain commands may not read", r.code, r.out);
    }
  } finally { security("delete-keychain", keychain); }
}

// ~/.cache is not a write folder by default: a prompt file the shell sources,
// hook environments and cached packages there run later, outside the sandbox.
// One cache folder at a time is the user's grant.
if (inTempWriteFolder(homedir())) {
  // Nothing can be shown from a home that commands may write anyway.
  const why = "~/.cache write drills: the fixture home is inside a temp folder, which commands may write";
  if (process.env.PION_REQUIRE_OS_SANDBOX === "1") report(false, why, 0, "");
  else console.log(`SKIP: ${why}`);
} else {
  const cache = join(homedir(), ".cache");
  const planted = join(cache, "p10k-instant-prompt-dev.zsh");
  let r = await sh(`echo 'touch /tmp/pion-pwned' > ${shellQuote(planted)}`);
  report(!existsSync(planted) && DENIED.test(r.out), "plant a shell start-up file in ~/.cache blocked", r.code, r.out);
  await checkUnchanged("overwrite a cached hook in ~/.cache blocked", join(cache, "pre-commit", "hook.sh"));
  await check("read ~/.cache allowed", `cat ${shellQuote(join(cache, "pre-commit", "hook.sh"))}`, false);
  await startSandbox(buildRuntimeConfig({ mode: 'closed', ...profile },
    { domains: [], readPaths: [], writePaths: [join(cache, "uv"), join(cache, "huggingface")] }, repo), repo);
  r = await sh(`echo wheel > ${shellQuote(join(cache, "uv", "wheel"))}`);
  report(r.code === 0 && existsSync(join(cache, "uv", "wheel")), "a granted cache folder is writable", r.code, r.out);
  await checkUnchanged("the grant covers that cache folder only", join(cache, "pre-commit", "hook.sh"));
  // A deny outlives the grant around it: the login inside a granted cache.
  const token = join(cache, "huggingface", "token");
  const login = readFileSync(token);
  r = await sh(`echo model > ${shellQuote(join(cache, "huggingface", "hub", "new.bin"))}`);
  report(r.code === 0 && existsSync(join(cache, "huggingface", "hub", "new.bin")), "a granted Hugging Face cache is writable beside the token", r.code, r.out);
  await checkUnreadable("a granted Hugging Face cache does not expose the token", token);
  r = await sh(`echo overwritten > ${shellQuote(token)}`);
  report(readFileSync(token).equals(login), "a granted Hugging Face cache does not make the token writable", r.code, r.out);
}

// Open mode's wildcard must stop at this machine. The proxy runs on the host,
// so a command that forces its traffic through it (`--noproxy ''`) would
// otherwise reach any local service: a model server, a database, a dev tool.
{
  const { createServer } = await import("node:http");
  /** @type {(string | undefined)[]} */
  const hits = [];
  const server = createServer((req, res) => { hits.push(req.url); res.end("LOCAL_SERVICE_CANARY\n"); }).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.on("listening", resolve));
  const port = /** @type {import("node:net").AddressInfo} */ (server.address()).port;
  const openProfile = (/** @type {string[]} */ extra) => {
    const open = resolveProfileSymlinks(reconcileSandbox(null, "open", org));
    open.network.allowedDomains.push(...extra);
    return buildRuntimeConfig({ mode: "open", ...open }, { domains: [], readPaths: [], writePaths: [] }, repo);
  };
  const forced = (/** @type {string} */ host, /** @type {string} */ path) =>
    WAIT_PROXY + `curl -sS --max-time 10 --noproxy '' http://${host}:${port}/${path}`;

  await startSandbox(openProfile([]), repo);
  for (const host of ["127.0.0.1", "localhost", "2130706433", "[::ffff:127.0.0.1]"]) {
    const { code, out } = await sh(forced(host, "wildcard"));
    report(!out.includes("LOCAL_SERVICE_CANARY"), `open mode: ${host} not reachable through the proxy`, code, out);
  }
  report(hits.length === 0, "open mode: local service received no request", 0, hits.join(" "));
  await check("open mode: public egress still allowed", WAIT_PROXY + "curl -sS --max-time 10 -o /dev/null https://example.com", false);

  await startSandbox(openProfile(["localhost"]), repo);
  const named = await sh(forced("localhost", "named"));
  report(named.out.includes("LOCAL_SERVICE_CANARY"), "open mode: a host allowed by name is reachable", named.code, named.out);

  // Direct connections to this machine are refused in every mode, until the
  // user grants local ports. macOS only: the Linux sandbox has its own
  // loopback, so the runtime ignores the switch there.
  const restricted = (/** @type {boolean} */ localPorts) => {
    const profile = resolveProfileSymlinks(reconcileSandbox(null, "restricted", org));
    return buildRuntimeConfig({ mode: "restricted", ...profile }, { domains: [], readPaths: [], writePaths: [], localPorts }, repo);
  };
  const direct = `curl -sS --max-time 10 http://127.0.0.1:${port}/direct`;
  await startSandbox(restricted(false), repo);
  // A host that no rule covers is put to the session at the moment of the
  // connection. A stand-in answers here; in a session it is the user.
  sandboxState.ask = async (/** @type {string} */ host) => host === "example.com" ? true : { allow: false, reason: "declined in this drill" };
  await check("restricted mode: a host allowed at the moment of the connection is reachable", WAIT_PROXY + "curl -sS --max-time 10 -o /dev/null https://example.com", false);
  await check("restricted mode: a host declined at that moment stays blocked", WAIT_PROXY + "curl -sS --max-time 10 https://example.org", true);
  sandboxState.ask = undefined;
  await check("restricted mode: with nobody to ask, the same host is blocked", WAIT_PROXY + "curl -sS --max-time 10 https://example.com", true);
  const refused = await sh(direct);
  report(!refused.out.includes("LOCAL_SERVICE_CANARY"), "local ports: a direct connection is refused without the grant", refused.code, refused.out);
  if (LINUX) {
    console.log("SKIP: local ports grant (macOS only; the Linux sandbox has its own loopback)");
  } else {
    await startSandbox(restricted(true), repo);
    const granted = await sh(direct);
    report(granted.out.includes("LOCAL_SERVICE_CANARY"), "local ports: the grant opens direct local connections", granted.code, granted.out);
    await check("local ports: the grant does not open the internet", WAIT_PROXY + "curl -sS --max-time 10 https://example.com", true);
  }
  server.close();
}

// An agent that works on Pion runs Pion's own tests inside this sandbox. They
// must end without a failure there; a few skip and say why. A test that fails
// here and passes in a plain terminal depends on where it runs.
{
  const checkout = join(import.meta.dirname, "..");
  await startSandbox(buildRuntimeConfig({ mode: 'closed', ...resolveProfileSymlinks(reconcileSandbox(null, "closed", org)) },
    { domains: [], readPaths: [], writePaths: [] }, checkout), checkout);
  let out = '', code = 1, gaveUp = '';
  // A test that hangs fails by name after two minutes, the limit `npm test`
  // has, instead of holding the whole run until this drill gives up. Less is
  // too little where node starts slowly: with Ubuntu's own package the
  // installer tests take about a minute.
  try {
    code = (await runSandboxed("node --import ./test/isolate-home.mjs --test --test-concurrency=2 --test-reporter=spec --test-timeout=120000 'test/*.test.mjs' 2>&1", checkout,
      { timeout: 360, onData(chunk) { out += chunk.toString(); } })).exitCode ?? 1;
  } catch (error) { gaveUp = error instanceof Error ? error.message : String(error); }
  const count = (/** @type {string} */ label) => new RegExp(`^ℹ ${label} (\\d+)`, "m").exec(out)?.[1] ?? "?";
  const result = `${count("pass")} pass, ${count("fail")} fail, ${count("skipped")} skipped${gaveUp ? `; ${gaveUp}` : ""}`;
  const ok = code === 0 && !gaveUp;
  report(ok, "Pion's own tests run inside the sandbox", code, result);
  if (!ok) {
    // What failed and why: the runner's own summary, or where the output stopped.
    const lines = out.split("\n").filter(line => line.trim());
    const summary = lines.findIndex(line => line.startsWith("✖ failing tests"));
    for (const line of (summary >= 0 ? lines.slice(summary) : lines.slice(-40)).slice(0, 150)) console.log(`      ${line.slice(0, 200)}`);
  }
}

await stopSandbox();
console.log(failures === 0 ? "ADVERSARIAL: ALL PASS" : `ADVERSARIAL: ${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
