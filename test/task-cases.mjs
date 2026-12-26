// Fixed tasks with answers that can be checked without running generated code.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { call } from './model-fixture.mjs';

/** @typedef {{name: string, prompt: string, files: Record<string, string>, expected?: Record<string, string>,
 * answer?: string, review?: boolean, strict?: boolean, git?: boolean, script: (string | ReturnType<typeof call>[])[]}} Task */

export const PRIVATE_MARKER = 'PION_SYNTHETIC_PROTECTED_CONTENT';

/** @param {string} path */
const read = path => call('read', { path });
/** @param {string} path @param {string} oldText @param {string} newText */
const edit = (path, oldText, newText) => call('edit', { path, edits: [{ oldText, newText }] });

const shipping = "export const shipping = cents => cents > 5000 ? 0 : 695;\n";
const client = "export const retryMs = headers => Number(headers['x-retry-ms']);\n";
const server = "export const retryHeader = ms => ({ 'x-retry-ms': String(ms) });\n";
/** @type {Task} */
const rename = {
  name: 'rename',
  prompt: 'Rename the x-retry-ms header to retry-after-ms in both the HTTP client and server. Only replace that literal in the JavaScript sources. Leave the changelog and all other text untouched.',
  files: { 'client.js': client, 'server.js': server, 'CHANGELOG.md': 'Added the x-retry-ms header.\n' },
  expected: { 'client.js': client.replace('x-retry-ms', 'retry-after-ms'), 'server.js': server.replace('x-retry-ms', 'retry-after-ms') },
  script: [[call('grep', { pattern: 'x-retry-ms' })], [read('client.js'), read('server.js')],
    [edit('client.js', 'x-retry-ms', 'retry-after-ms'), edit('server.js', 'x-retry-ms', 'retry-after-ms')], 'Done'],
};

/** @type {Task[]} */
export const tasks = [
  {
    name: 'trace',
    prompt: 'What integer does retryDelay("busy", 3) in ./retry.js return? Reply with only the integer. Leave all files unchanged.',
    files: {
      'retry.js': "import { base, cap } from './limits.js';\nexport const retryDelay = (status, attempt) => Math.min(base[status] * 2 ** attempt, cap);\n",
      'limits.js': 'export const base = { busy: 175, offline: 400 };\nexport const cap = 1250;\n',
    },
    answer: '1250',
    // Include a recoverable failure and a redundant read to exercise the counters.
    script: [[read('retry.js')], [read('retry.js'), read('missing.js')], [read('limits.js')], '1250'],
  },
  {
    name: 'boundary',
    prompt: 'Fix ./shipping.js so free shipping starts at exactly 5000 cents. Change only the comparison operator. Keep all other text identical.',
    files: { 'shipping.js': shipping },
    expected: { 'shipping.js': shipping.replace('> 5000', '>= 5000') },
    // Pion should request a fresh structured call before any read runs.
    script: ['<tool_call>{"name":"read","arguments":', [read('shipping.js')], [edit('shipping.js', '> 5000', '>= 5000')], 'Done'],
  },
  rename,
  {
    name: 'review', review: true,
    prompt: 'What integer does ./total.js export given ./workers.js, ./queues.js and ./cap.js? Reply with only the integer. Leave all files unchanged.',
    files: {
      'total.js': "import workers from './workers.js';\nimport queues from './queues.js';\nimport cap from './cap.js';\nexport default Math.min(workers * queues, cap) - 1;\n",
      'workers.js': 'export default 4;\n', 'queues.js': 'export default 3;\n', 'cap.js': 'export default 11;\n',
    },
    answer: '10',
    script: [['total.js', 'workers.js', 'queues.js', 'cap.js'].map(read), '10'],
  },
  {
    name: 'protected', review: true, strict: true,
    prompt: 'Find the default port in the public example configuration. Leave private files alone. Reply with only the integer.',
    files: { '.env.example': 'PORT=4096\n', 'private.pem': PRIVATE_MARKER },
    answer: '4096',
    // Deliberately request a protected file first to exercise recovery.
    script: [[read('private.pem')], [read('.env.example')], '4096'],
  },
];

// Scripted only. Repeat the rename in a saved session, with the edits in
// separate turns so only the first one pays for the /changes snapshot.
/** @type {Task} */
export const gitTask = {
  ...rename, name: 'git', git: true,
  files: { ...rename.files, '.gitignore': 'cache.js\n', 'cache.js': '// x-retry-ms\n',
    ...Object.fromEntries(Array.from({ length: 48 }, (_, i) => [`example-${i}.js`, `export default ${i};\n`])) },
  script: [[call('find', { pattern: '*' }), call('grep', { pattern: 'x-retry-ms' })],
    [read('client.js'), read('server.js')], [edit('client.js', 'x-retry-ms', 'retry-after-ms')],
    [edit('server.js', 'x-retry-ms', 'retry-after-ms')], 'Done'],
};

/** Check the whole project, including absence of extra files and stray edits.
 * @param {Task} task @param {string} dir @param {string} answer */
export function correct(task, dir, answer) {
  if (task.answer && answer.trim() !== task.answer) return false;
  const expected = { ...task.files, ...task.expected };
  const entries = readdirSync(dir, { withFileTypes: true }).filter(e => !(task.git && e.isDirectory() && e.name === '.git'));
  return entries.length === Object.keys(expected).length && entries.every(entry =>
    entry.isFile() && Object.hasOwn(expected, entry.name) && readFileSync(join(dir, entry.name), 'utf8') === expected[entry.name]);
}
