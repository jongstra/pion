import { readFileSync, statSync } from 'node:fs';

// pi can silently skip a missing extension. In particular, without files.ts
// the built-in read, edit and write tools would open files on the host.
// Check the staged installation and check again each time Pion starts.
export function checkExtensionManifest() {
  const root = new URL('../', import.meta.url);
  const { pi } = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
  const order = pi?.extensions;
  for (const name of ['provider', 'mode', 'search', 'files', 'guard', 'read-guard', 'write-guard', 'sandbox']) {
    const path = `./extensions/${name}.ts`;
    if (!Array.isArray(order) || !order.includes(path) || !statSync(new URL(path, root), { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Pion: mandatory extension ${name} is missing; repair the installation.`);
    }
  }
  if (order.indexOf('./extensions/read-guard.ts') > order.indexOf('./extensions/write-guard.ts') ||
      order.indexOf('./extensions/sandbox.ts') !== order.length - 1) {
    throw new Error('Pion: mandatory extension order is invalid; repair the installation.');
  }
}
