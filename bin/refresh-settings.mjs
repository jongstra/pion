#!/usr/bin/env node
// For install.sh: give an existing settings.json Pion's request settings
// (refreshRequestSettings), and say what was done. The launcher does the same
// at every start; here a reinstall repairs the file before the first one.
import { refreshNotes, refreshRequestSettings } from '../lib/settings.mjs';

const [settings, template] = process.argv.slice(2);
if (!settings || !template) {
  console.error('Usage: refresh-settings.mjs <settings.json> <template settings.json>');
  process.exit(2);
}
const notes = refreshNotes(refreshRequestSettings(settings, template));
console.log(notes.length
  ? [`    ${settings} exists. Pion's settings for a slow model server:`, ...notes.map(note => `      ${note}`)].join('\n')
  : `    ${settings} exists, leaving untouched`);
