#!/usr/bin/env node
// Validate the staged distribution before replacing an installed runtime.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkExtensionManifest } from '../lib/extension-check.mjs';
import { FORWARD_LISTED, GUARDED_TOOLS, SANDBOXED_TOOLS } from '../lib/guard.mjs';
checkExtensionManifest();
const root = fileURLToPath(new URL('../', import.meta.url));
const fixture = mkdtempSync(join(tmpdir(), 'pion-smoke-'));
const cwd = process.cwd();
process.env.PI_CODING_AGENT_DIR = fixture;
process.env.PI_OFFLINE = '1';
process.chdir(fixture);
try {
  const { discoverAndLoadExtensions } = await import('../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js');
  const loaded = await discoverAndLoadExtensions([root, join(root, 'extensions/web.ts')], fixture, fixture);
  if (loaded.errors.length) throw new Error(loaded.errors.map(e => `${e.path}: ${e.error}`).join('\n'));
  const required = [...GUARDED_TOOLS, ...SANDBOXED_TOOLS].filter(name => !FORWARD_LISTED.includes(name));
  for (const name of [...required, 'web_search', 'web_fetch', 'subagent']) {
    if (!loaded.extensions.some(e => e.tools.has(name))) throw new Error(`Missing Pion tool: ${name}`);
  }
  console.log('Pion runtime: extensions and tool registrations verified');
} finally {
  process.chdir(cwd);
  rmSync(fixture, { recursive: true, force: true });
}
