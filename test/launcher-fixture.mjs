// Shared fixture for the launcher tests: a Pion package folder the launcher
// accepts, with pi replaced by a stub. Not a test file itself.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { projectStatePath } from "../lib/paths.mjs";

export const CHECKOUT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const LAUNCHER = join(CHECKOUT, "bin", "pion");

// The stub logs its argv to $PI_LOG and can, on request:
//   PI_STUB_FLAG     write a restart marker once, the way extensions/mode.ts
//                    would (inheriting $PION_LAUNCHER_PID)
//   PI_STUB_ENV      dump the environment it was started with, as JSON
//   PI_STUB_EXIT     exit with this code
//   PI_STUB_WAIT     stay alive until SIGINT, then exit 7 (pi owns Ctrl+C)
const STUB = `const fs = require("node:fs");
fs.appendFileSync(process.env.PI_LOG, process.argv.slice(2).join(" ") + "\\n");
if (process.env.PI_STUB_ENV) fs.writeFileSync(process.env.PI_STUB_ENV, JSON.stringify(process.env));
const flag = process.env.PI_STUB_FLAG;
const marker = process.env.PI_STUB_MARKER;
if (flag && fs.existsSync(flag) && !fs.existsSync(marker)) {
  fs.rmSync(flag);
  fs.mkdirSync(require("node:path").dirname(marker), { recursive: true });
  fs.writeFileSync(marker, process.env.PI_STUB_SESSION + "\\n" + (process.env.PI_STUB_OWNER || process.env.PION_LAUNCHER_PID) + "\\n");
}
if (process.env.PI_STUB_WAIT) {
  process.on("SIGINT", () => { fs.appendFileSync(process.env.PI_LOG, "stub got SIGINT\\n"); process.exit(7); });
  setInterval(() => {}, 1000);
} else if (process.env.PI_STUB_EXIT) process.exit(Number(process.env.PI_STUB_EXIT));
`;

/** A pion package dir the launcher accepts, plus an empty project to run it in. */
export function fixture() {
  const pkg = mkdtempSync(join(tmpdir(), "pion-launch-pkg-"));
  cpSync(join(CHECKOUT, "lib"), join(pkg, "lib"), { recursive: true });
  cpSync(join(CHECKOUT, "templates", "agent"), join(pkg, "templates", "agent"), { recursive: true });
  cpSync(join(CHECKOUT, "org-config.json"), join(pkg, "org-config.json"));
  mkdirSync(join(pkg, "extensions"), { recursive: true });
  writeFileSync(join(pkg, "extensions", "web.ts"), "");
  mkdirSync(join(pkg, "node_modules", "@anthropic-ai", "sandbox-runtime"), { recursive: true });
  // The launcher runs `node <pkg>/node_modules/@earendil-works/pi-coding-agent/dist/cli.js`
  // with lib/runtime.mjs preloaded; the fixture's preload is a no-op.
  writeFileSync(join(pkg, "lib", "runtime.mjs"), "");
  const piDist = join(pkg, "node_modules", "@earendil-works", "pi-coding-agent", "dist");
  mkdirSync(piDist, { recursive: true });
  writeFileSync(join(piDist, "cli.js"), STUB);
  const repo = mkdtempSync(join(tmpdir(), "pion-launch-repo-"));
  const log = join(repo, "pi-args.log");
  return { pkg, repo, log, agentHome: join(pkg, "agent-home") };
}

// The restart marker, like the mode, lives in Pion's config folder.
/** @param {ReturnType<typeof fixture>} f */
export function markerPath(f) {
  const file = projectStatePath(f.repo, "pion-restart", f.agentHome);
  mkdirSync(dirname(file), { recursive: true });
  return file;
}

// The mode lives in Pion's config folder, keyed on the project path.
/** @param {ReturnType<typeof fixture>} f  @param {string} mode */
export function setMode(f, mode) {
  const file = projectStatePath(f.repo, "pion.json", f.agentHome);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ mode }));
}

/** The environment a launcher run gets. @param {ReturnType<typeof fixture>} f  @param {Record<string, string>} extraEnv */
export function launcherEnv(f, extraEnv = {}) {
  return {
    ...process.env,
    PION_DIR: f.pkg,
    PION_AGENT_DIR: f.agentHome,
    PION_AUTOSTART_LMS: "0",
    PI_LOG: f.log,
    PI_STUB_MARKER: markerPath(f),
    ...extraEnv,
  };
}

/** @param {ReturnType<typeof fixture>} f */
export function piRuns(f) {
  return existsSync(f.log) ? readFileSync(f.log, "utf8").trim().split("\n") : [];
}

/** @param {ReturnType<typeof fixture>} f  @param {Record<string, string>} extraEnv  @param {string[]} args */
export function runLauncher(f, extraEnv = {}, args = []) {
  const res = spawnSync("sh", [LAUNCHER, ...args], { cwd: f.repo, env: launcherEnv(f, extraEnv), encoding: "utf8", timeout: 30000 });
  return { status: res.status, signal: res.signal, stdout: res.stdout, stderr: res.stderr, runs: piRuns(f) };
}
