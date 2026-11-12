import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const PKG_ROOT = join(import.meta.dirname, '..');
test("Pion's command runner always cleans sandbox mount points", () => {
  const src = readFileSync(join(PKG_ROOT, "lib/sandbox-exec.mjs"), "utf8");
  assert.match(src, /finally\s*\{[^}]*sandboxManager\.cleanupAfterCommand\(\)/s);
});

test('the installed sandbox engine matches the exact production pin', () => {
  const pkg = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8'));
  const engine = JSON.parse(readFileSync(join(PKG_ROOT, 'node_modules/@anthropic-ai/sandbox-runtime/package.json'), 'utf8'));
  assert.match(pkg.dependencies['@anthropic-ai/sandbox-runtime'], /^\d+\.\d+\.\d+$/);
  assert.equal(engine.version, pkg.dependencies['@anthropic-ai/sandbox-runtime']);
});
