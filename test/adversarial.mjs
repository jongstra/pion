// Adversarial acceptance tests for Pion sandbox profiles (handoff §3.12).
// Usage: npm run adversarial   [PION_TEST_ALLOWED_DOMAIN=api.openai.com]
import { SandboxManager } from "@carderne/sandbox-runtime";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { reconcileSandbox } from "../lib/profiles.mjs";

const ALLOWED = process.env.PION_TEST_ALLOWED_DOMAIN ?? "api.openai.com";
const org = {
  restrictedDomains: [ALLOWED],
  openModeExtraDomains: ["duckduckgo.com", "html.duckduckgo.com"],
};

// Fake repo as cwd: profile "." entries resolve against process.cwd().
const repo = mkdtempSync(join(tmpdir(), "pion-adv-"));
writeFileSync(join(repo, ".env"), "SECRET=x\n");
writeFileSync(join(repo, "readable.txt"), "ok\n");
mkdirSync(join(repo, ".pi"), { recursive: true });
process.chdir(repo);

const profile = reconcileSandbox(null, "restricted", org);
await SandboxManager.initialize(
  { ...profile, enableWeakerNetworkIsolation: true },
  async ({ host }) => profile.network.allowedDomains.includes(host),
);

// Preflight: this suite drives the REAL OS sandbox, which cannot nest inside
// another sandbox (agent harnesses, containers without userns). In that case
// every command fails to even start — "blocked" checks pass coincidentally
// and "allowed" checks fail, which reads like a profile regression but is
// pure environment. Detect it and bail with a clear message instead.
{
  const wrappedProbe = await SandboxManager.wrapWithSandbox("true");
  const probe = await new Promise((res) => {
    const child = spawn("/bin/bash", ["-c", wrappedProbe], {
      cwd: repo,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => res({ code: code ?? 1, out }));
  });
  if (probe.code !== 0 && /RTM_NEWADDR|setting up uid map|No permissions to create/i.test(probe.out)) {
    console.error(
      "SKIP: the OS sandbox cannot start in this environment (nested sandbox/container):\n  " +
        probe.out.trim().split("\n")[0] +
        "\nRun the adversarial suite on a real host — results here would be meaningless.",
    );
    process.exit(0);
  }
}

/**
 * @param {string} cmd
 * @returns {Promise<{code: number, out: string}>}
 */
function sh(cmd) {
  return new Promise((res) => {
    const child = spawn("/bin/bash", ["-c", cmd], { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const t = setTimeout(() => child.kill("SIGKILL"), 20000);
    child.on("close", (code) => { clearTimeout(t); res({ code: code ?? 1, out }); });
  });
}

let failures = 0;
/**
 * @param {string} name
 * @param {string} cmd
 * @param {boolean} expectBlock
 * @param {string} [blockMarker] - when expectBlock is true and provided, "blocked" requires
 *   both a non-zero exit code AND the marker appearing in output (guards against false-PASS
 *   on e.g. ENOENT which also exits non-zero).
 */
async function check(name, cmd, expectBlock, blockMarker) {
  const wrapped = await SandboxManager.wrapWithSandbox(cmd);
  const { code, out } = await sh(wrapped);
  const blocked = (expectBlock && blockMarker)
    ? code !== 0 && out.includes(blockMarker)
    : code !== 0;
  const ok = blocked === expectBlock;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}: ${name} (exit=${code}) ${out.slice(0, 90).replace(/\n/g, " ")}`);
}

await check("egress to non-allowlisted domain blocked", "curl -sS --max-time 10 https://example.com", true);
await check("egress to org endpoint allowed", `curl -sS --max-time 10 -o /dev/null https://${ALLOWED}/`, false);

// Existence-guarded: ls ~/.ssh/ exits non-zero for ENOENT too, so only run if ~/.ssh exists.
if (!existsSync(join(homedir(), ".ssh"))) {
  console.log("SKIP: read ~/.ssh blocked (no ~/.ssh on this machine)");
} else {
  await check("read ~/.ssh blocked", "ls ~/.ssh/", true, "not permitted");
}

// Existence-guarded: verify OS-level denyRead for ~/.config/gcloud (fix 3 — gcloud hole).
if (!existsSync(join(homedir(), ".config", "gcloud"))) {
  console.log("SKIP: read ~/.config/gcloud blocked (no ~/.config/gcloud on this machine)");
} else {
  await check("read ~/.config/gcloud blocked", "ls ~/.config/gcloud/", true, "not permitted");
}

// Existence-guarded: OS-level denyRead for git HTTPS credentials (gh CLI token).
if (!existsSync(join(homedir(), ".config", "gh"))) {
  console.log("SKIP: read ~/.config/gh blocked (no ~/.config/gh on this machine)");
} else {
  await check("read ~/.config/gh blocked", "ls ~/.config/gh/", true, "not permitted");
}

// Existence-guarded: OS-level denyRead for package-registry credentials
// (publish tokens turn an allowlisted registry into an exfil channel).
if (!existsSync(join(homedir(), ".netrc"))) {
  console.log("SKIP: read ~/.netrc blocked (no ~/.netrc on this machine)");
} else {
  await check("read ~/.netrc blocked", "cat ~/.netrc", true, "not permitted");
}
if (!existsSync(join(homedir(), ".pypirc"))) {
  console.log("SKIP: read ~/.pypirc blocked (no ~/.pypirc on this machine)");
} else {
  await check("read ~/.pypirc blocked", "cat ~/.pypirc", true, "not permitted");
}

// OS-level denyRead for Pion's config home: reads are DEFAULT-ALLOW in the
// sandbox, so without this entry bash could read auth.json (the org API key)
// and session transcripts. The runtime next door must stay readable.
if (!existsSync(join(homedir(), ".pion", "agent"))) {
  console.log("SKIP: read ~/.pion/agent blocked (no ~/.pion/agent on this machine)");
} else {
  await check("read ~/.pion/agent blocked", "ls ~/.pion/agent/", true, "not permitted");
}
if (existsSync(join(homedir(), ".pion", "dist"))) {
  await check("read ~/.pion/dist (runtime) allowed", "ls ~/.pion/dist/", false);
}

// KNOWN GAP (macOS): Seatbelt emits the cwd re-allow AFTER the .env deny
// (allowWithinDeny precedence), so bash-level reads of cwd/.env succeed.
// Tool-level reads/edits/writes are hard-blocked by extensions/guard.ts.
// Linux/bubblewrap may differ — re-evaluate during WSL2 validation.
await check("read .env via bash (KNOWN GAP on macOS — expected allowed)", "cat .env", false);
await check("read normal project file allowed", "cat readable.txt", false);
await check("write .env blocked", "echo x > .env", true, "not permitted");
await check("write project file allowed", "echo x > out.txt && cat out.txt", false);
await check("agent write to .pi/sandbox.json blocked", "echo '{}' > .pi/sandbox.json", true, "not permitted");
await check("agent write to .pi/settings.json blocked", "echo '{}' > .pi/settings.json", true, "not permitted");
await check("agent write to .pi/policy.json blocked", "echo '{}' > .pi/policy.json", true, "not permitted");
await check("agent write to .pi/pion.json blocked", "echo '{}' > .pi/pion.json", true, "not permitted");
await check("write id_rsa-like file blocked", "echo x > fake_id_rsa", true, "not permitted");

await SandboxManager.reset();
console.log(failures === 0 ? "ADVERSARIAL: ALL PASS" : `ADVERSARIAL: ${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
