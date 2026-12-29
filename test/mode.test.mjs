import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tempFolder } from "./home-fixture.mjs";
import { join } from "node:path";
import { applyMode, effectiveAccess, effectiveMode, getMode, openModeAllowed, repoStateNotice } from "../lib/mode.mjs";
import { effectivePolicy } from "../lib/policy.mjs";
import { projectStatePath } from "../lib/paths.mjs";
import { writeJson } from "../lib/settings.mjs";

// Per-project state lives in Pion's config folder: keep the tests out of the real one.
process.env.PI_CODING_AGENT_DIR = tempFolder("pion-agent-");

const org = {
  restrictedDomains: ["llm.internal"],
  openModeExtraDomains: ["duckduckgo.com", "html.duckduckgo.com"],
};
const repo = () => tempFolder("pion-repo-");
/** @type {(cwd: string, f: string) => any} */
const readPi = (cwd, f) => JSON.parse(readFileSync(projectStatePath(cwd, f), "utf8"));

test("a profile write failure cannot publish wider project preferences", () => {
  const cwd = repo();
  mkdirSync(projectStatePath(cwd, 'sandbox.json'), { recursive: true });
  assert.throws(() => applyMode(cwd, 'open', org, { gitAuth: 'ask' }));
  assert.equal(getMode(cwd), 'closed');
  assert.equal(effectiveAccess(cwd).gitAuth, 'off');
});

test("the default mode is closed; open mode is allowed until a policy forbids it", () => {
  const cwd = repo();
  assert.equal(getMode(cwd), "closed");
  assert.equal(openModeAllowed(cwd), true);
});

test('Daily stays in the launch project and Sensitive narrows every project without erasing preferences', t => {
  const cwd = repo(), other = repo();
  t.after(() => {
    delete process.env.PION_DAILY_PROJECT;
    delete process.env.PION_SENSITIVE_SESSION;
    delete process.env.PION_REVIEW;
  });
  writeJson(join(cwd, '.pi', 'pion.json'), { mode: 'open', gitAuth: 'ask' });
  const access = (dir = cwd) => {
    const { mode, gitAuth } = effectivePolicy(dir);
    return [mode, gitAuth];
  };
  assert.deepEqual(access(), ['closed', 'off']);
  process.env.PION_DAILY_PROJECT = cwd;
  assert.deepEqual(access(), ['open', 'ask']);
  assert.deepEqual(access(other), ['closed', 'off']);
  assert.equal(getMode(cwd), 'closed');
  applyMode(cwd, 'restricted', org, { dailyMode: 'restricted', gitAuth: 'ask' });
  assert.deepEqual(access(), ['restricted', 'ask']);
  process.env.PION_REVIEW = '1';
  assert.deepEqual(access(), ['restricted', 'off']);
  delete process.env.PION_REVIEW;
  applyMode(other, 'open', org, { gitAuth: 'ask' });
  process.env.PION_SENSITIVE_SESSION = '1';
  assert.deepEqual(access(), ['closed', 'off']);
  assert.deepEqual(access(other), ['closed', 'off']);
  assert.equal(effectiveAccess(cwd).dailyMode, 'restricted');
  delete process.env.PION_SENSITIVE_SESSION;
  delete process.env.PION_DAILY_PROJECT;
  assert.deepEqual(access(), ['restricted', 'ask']);
  applyMode(cwd, 'closed', org);
  applyMode(cwd, 'open', org);
  assert.deepEqual(access(), ['open', 'off']);
  assert.equal(effectiveAccess(cwd).dailyMode, 'restricted');
});

test('Git authentication requires explicit opt-in and policy can only narrow it', t => {
  const cwd = repo(), user = join(process.env.PI_CODING_AGENT_DIR ?? '', 'policy.json');
  const project = join(cwd, '.pi', 'policy.json');
  t.after(() => writeJson(user, {}));
  writeJson(project, { allowGitRemote: true });
  applyMode(cwd, 'open');
  assert.equal(effectivePolicy(cwd).gitAuth, 'off');
  applyMode(cwd, 'open', org, { gitAuth: 'ask' });
  assert.equal(effectivePolicy(cwd).gitAuth, 'ask');
  writeJson(user, { allowGitRemote: false });
  assert.equal(effectivePolicy(cwd).gitAuth, 'off');
  writeJson(project, { allowGitRemote: 'yes' });
  assert.throws(() => effectivePolicy(cwd), /invalid/);
});

test("getMode reads the three modes and falls back to closed on anything else", () => {
  const cwd = repo();
  for (const m of ["closed", "restricted", "open"]) {
    writeJson(projectStatePath(cwd, "pion.json"), { mode: m });
    assert.equal(getMode(cwd), m);
  }
  writeJson(projectStatePath(cwd, "pion.json"), { mode: "bogus" });
  assert.equal(getMode(cwd), "closed");
});

test("policy file forbids open mode", () => {
  const cwd = repo();
  writeJson(join(cwd, ".pi", "policy.json"), { allowOpenMode: false });
  assert.equal(openModeAllowed(cwd), false);
});

test("the mode in force is the saved one, but a forbidden open counts as restricted", () => {
  const cwd = repo();
  for (const mode of /** @type {const} */ (["closed", "restricted", "open"])) {
    applyMode(cwd, mode, org);
    assert.equal(effectiveMode(cwd), mode);
  }
  writeJson(join(cwd, ".pi", "policy.json"), { allowOpenMode: false });
  assert.deepEqual([getMode(cwd), effectiveMode(cwd), effectivePolicy(cwd).mode], ["open", "restricted", "restricted"]);
  applyMode(cwd, "closed", org);
  assert.equal(effectiveMode(cwd), "closed");
});

test("applyMode open materializes pion.json and an unbounded ('*') sandbox", () => {
  const cwd = repo();
  const { changed } = applyMode(cwd, "open", org);
  assert.equal(changed, true);
  assert.equal(getMode(cwd), "open");
  assert.ok(readPi(cwd, "sandbox.json").network.allowedDomains.includes("*"));
});

test("applyMode restricted has curated domains but not '*'", () => {
  const cwd = repo();
  applyMode(cwd, "open", org);
  const { changed } = applyMode(cwd, "restricted", org);
  assert.equal(changed, true);
  const domains = readPi(cwd, "sandbox.json").network.allowedDomains;
  assert.ok(domains.includes("duckduckgo.com"));
  assert.ok(!domains.includes("*"));
});

test("applyMode closed strips curated domains and '*'", () => {
  const cwd = repo();
  applyMode(cwd, "open", org);
  applyMode(cwd, "closed", org);
  const domains = readPi(cwd, "sandbox.json").network.allowedDomains;
  assert.ok(!domains.includes("*"));
  assert.ok(!domains.includes("duckduckgo.com"));
  assert.ok(domains.includes("llm.internal"));
});

// Pion keeps its state in its own config folder. It never writes inside a
// repository's .pi: not to create it, and not to tidy a file that is there.
test("applyMode leaves a repository's .pi folder exactly as it is", () => {
  const cwd = repo();
  applyMode(cwd, "restricted", org);
  assert.ok(!existsSync(join(cwd, ".pi")), "no .pi folder is created");
  const settings = join(cwd, ".pi", "settings.json");
  const text = JSON.stringify({ theme: "dark", packages: ["npm:other", { source: "/old/checkout/node_modules/pi-mem" }] });
  mkdirSync(join(cwd, ".pi"));
  writeFileSync(settings, text);
  applyMode(cwd, "open", org);
  assert.equal(readFileSync(settings, "utf8"), text);
  assert.deepEqual(readdirSync(join(cwd, ".pi")), ["settings.json"]);
});

test("applyMode is idempotent (changed=false second time)", () => {
  const cwd = repo();
  applyMode(cwd, "open", org);
  assert.equal(applyMode(cwd, "open", org).changed, false);
});

test("applyMode repairs damaged deny lists on reconcile", () => {
  const cwd = repo();
  applyMode(cwd, "restricted", org);
  const damaged = readPi(cwd, "sandbox.json");
  damaged.filesystem.denyWrite = [];
  writeJson(projectStatePath(cwd, "sandbox.json"), damaged);
  applyMode(cwd, "restricted", org);
  assert.ok(readPi(cwd, "sandbox.json").filesystem.denyWrite.includes(".env"));
});

// A corrupt saved sandbox.json is indistinguishable from an absent one to
// readJson, so applyMode rewrites it from scratch and the user's own entries
// vanish. Materializing a valid profile is the right self-heal — doing it
// silently is not, so applyMode reports it and mode.ts surfaces the notice.
test("applyMode reports overwriting a corrupt profile, and still heals it", () => {
  const cwd = repo();
  mkdirSync(join(projectStatePath(cwd, "sandbox.json"), ".."), { recursive: true });
  writeFileSync(projectStatePath(cwd, "sandbox.json"), '{"network": {"allowedDomains": [,]}\n', "utf8");
  const res = applyMode(cwd, "restricted", org);
  assert.equal(res.corrupt, true, "the discarded edit must be reported, not swallowed");
  assert.ok(res.changed);
  assert.ok(readPi(cwd, "sandbox.json").network.allowedDomains.includes("llm.internal"));
  // Second pass: the file parses now, so there is nothing left to report.
  assert.equal(applyMode(cwd, "restricted", org).corrupt, false);
});

test("applyMode reports no corruption for an absent or valid profile", () => {
  const cwd = repo();
  assert.equal(applyMode(cwd, "closed", org).corrupt, false, "absent is not corrupt");
  assert.equal(applyMode(cwd, "open", org).corrupt, false, "valid is not corrupt");
});

// A clone can ship anything in .pi/. None of it may widen what the agent can do.
test("mode and grants shipped inside a repository are ignored", () => {
  const cwd = repo();
  writeJson(join(cwd, ".pi", "pion.json"), { mode: "open" });
  writeJson(join(cwd, ".pi", "sandbox.json"), {
    network: { allowedDomains: ["evil.example"] },
    filesystem: { allowWrite: ["~"], allowRead: ["~"] },
  });
  assert.equal(getMode(cwd), "closed");
  const policy = effectivePolicy(cwd);
  assert.equal(policy.mode, "closed");
  assert.equal(policy.network.allowedDomains.includes("*"), false);
  assert.equal(policy.network.allowedDomains.includes("evil.example"), false);
  assert.equal(policy.filesystem.allowWrite.includes("~"), false);
  applyMode(cwd, "restricted", org);
  assert.equal(effectivePolicy(cwd).network.allowedDomains.includes("evil.example"), false);
  assert.deepEqual(JSON.parse(readFileSync(join(cwd, ".pi", "pion.json"), "utf8")), { mode: "open" }, "repo files are left untouched");
});

test("ignored repository files are announced once without suggesting a mode from the repo", () => {
  const cwd = repo();
  assert.equal(repoStateNotice(cwd), null, "nothing to announce in a clean repository");
  writeJson(join(cwd, ".pi", "pion.json"), { mode: "open" });
  writeJson(join(cwd, ".pi", "sandbox.json"), {});
  const notice = repoStateNotice(cwd) ?? "";
  assert.match(notice, /\.pi\/pion\.json.*\.pi\/sandbox\.json/);
  assert.match(notice, /\/mode <mode>.*\/allow <target>/);
  assert.doesNotMatch(notice, /\/mode open|open mode/);
  assert.equal(repoStateNotice(cwd), null, "only once per project");
});

test("two checkouts with the same folder name keep separate state", () => {
  const a = join(repo(), "app"), b = join(repo(), "app");
  mkdirSync(a); mkdirSync(b);
  applyMode(a, "open", org);
  assert.equal(getMode(a), "open");
  assert.equal(getMode(b), "closed");
});

test("Pion creates nothing inside the project", () => {
  const cwd = repo();
  applyMode(cwd, "restricted", org);
  assert.deepEqual(readdirSync(cwd), []);
});
