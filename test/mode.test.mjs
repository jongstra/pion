import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMode, getMode, openModeAllowed, requestRestart } from "../lib/mode.mjs";
import { writeJson } from "../lib/settings.mjs";

const org = {
  restrictedDomains: ["llm.internal"],
  openModeExtraDomains: ["duckduckgo.com", "html.duckduckgo.com"],
};
const repo = () => mkdtempSync(join(tmpdir(), "pion-repo-"));
/** @type {(cwd: string, f: string) => any} */
const readPi = (cwd, f) => JSON.parse(readFileSync(join(cwd, ".pi", f), "utf8"));

test("default mode is restricted; policy defaults to allowed", () => {
  const cwd = repo();
  assert.equal(getMode(cwd), "closed");
  assert.equal(openModeAllowed(cwd), true);
});

test("getMode reads the three modes and falls back to closed on anything else", () => {
  const cwd = repo();
  for (const m of ["closed", "restricted", "open"]) {
    writeJson(join(cwd, ".pi", "pion.json"), { mode: m });
    assert.equal(getMode(cwd), m);
  }
  writeJson(join(cwd, ".pi", "pion.json"), { mode: "bogus" });
  assert.equal(getMode(cwd), "closed");
});

test("policy file forbids open mode", () => {
  const cwd = repo();
  writeJson(join(cwd, ".pi", "policy.json"), { allowOpenMode: false });
  assert.equal(openModeAllowed(cwd), false);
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

test("applyMode never writes package entries (websearch loads via launcher -e)", () => {
  const cwd = repo();
  applyMode(cwd, "open", org);
  assert.ok(!existsSync(join(cwd, ".pi", "settings.json")));
});

test("applyMode removes legacy open-mode package entries, keeps others", () => {
  const cwd = repo();
  writeJson(join(cwd, ".pi", "settings.json"), {
    theme: "dark",
    packages: [
      "npm:other",
      { source: "/old/checkout/node_modules/pi-native-search" },
      { source: "/old/checkout/node_modules/pi-mem" },
    ],
  });
  const { changed } = applyMode(cwd, "restricted", org);
  assert.equal(changed, true);
  const settings = readPi(cwd, "settings.json");
  assert.deepEqual(settings.packages, ["npm:other"]);
  assert.equal(settings.theme, "dark");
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
  writeJson(join(cwd, ".pi", "sandbox.json"), damaged);
  applyMode(cwd, "restricted", org);
  assert.ok(readPi(cwd, "sandbox.json").filesystem.denyWrite.includes(".env"));
});

test("requestRestart writes the session id and owning launcher pid into the marker", () => {
  const cwd = repo();
  process.env.PION_LAUNCHER_PID = "12345";
  try {
    requestRestart(cwd, "0199c3a7-1111-2222-3333-444455556666");
  } finally {
    delete process.env.PION_LAUNCHER_PID;
  }
  assert.ok(existsSync(join(cwd, ".pi", "pion-restart")));
  assert.equal(
    readFileSync(join(cwd, ".pi", "pion-restart"), "utf8"),
    "0199c3a7-1111-2222-3333-444455556666\n12345\n",
  );
});

test("requestRestart outside a pion launcher writes an unowned marker", () => {
  const cwd = repo();
  requestRestart(cwd);
  assert.equal(readFileSync(join(cwd, ".pi", "pion-restart"), "utf8"), "\n\n");
});
