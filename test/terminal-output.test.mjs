// What the model, a repository or a command chose is drawn by pi with its
// escape sequences. None of them may reach the terminal and redraw a question.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Image, Markdown, Text, TuiMainScreen, TuiAltScreen, setCapabilities, resetCapabilitiesCache, hyperlink, visibleWidth } from '@earendil-works/pi-tui';
import { createWriteToolDefinition, createBashToolDefinition, createReadToolDefinition, createEditToolDefinition, getMarkdownTheme, initTheme } from '@earendil-works/pi-coding-agent';
import { theme } from '../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js';
import { ExtensionSelectorComponent } from '../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/extension-selector.js';
import { cleanPrintOutput, cleanTerminalText, enforceTerminalPolicy } from '../lib/terminal-output.mjs';

const E = '\x1b', BEL = '\x07';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
enforceTerminalPolicy(TuiMainScreen, TuiAltScreen, Image);
initTheme('dark');

const ATTACKS = {
  'cursor up': `${E}[1A`, 'erase line': `${E}[2K`, 'home': `${E}[H`, 'erase screen': `${E}[2J`, 'column': `${E}[1G`, 'scroll': `${E}[5S`, 'insert line': `${E}[3L`,
  'alternate screen': `${E}[?1049h`, 'hide cursor': `${E}[?25l`, 'position': `${E}[3;4H`, 'report': `${E}[6n`, 'reset': `${E}c`, 'save': `${E}7`, 'index': `${E}D`, 'reverse index': `${E}M`,
  'title': `${E}]0;x${BEL}`, 'clipboard': `${E}]52;c;ZXZpbA==${BEL}`, 'clipboard ST': `${E}]52;c;ZXZpbA==${E}\\`, 'notify': `${E}]9;x${BEL}`, 'palette': `${E}]4;0;#fff${BEL}`,
  'dcs': `${E}P1$r0m${E}\\`, 'pm': `${E}^x${E}\\`, 'sos': `${E}Xx${E}\\`, 'kitty': `${E}_Ga=T,f=100,q=2,C=1,c=80,r=24,i=1;${PNG}${E}\\`, 'kitty, no id': `${E}_Ga=T,f=100;${PNG}${E}\\`, 'kitty delete': `${E}_Ga=d,d=A${E}\\`, 'kitty part': `${E}_Gm=0;${PNG}${E}\\`,
  'iterm': `${E}]1337;File=inline=1:${PNG}${BEL}`, 'iterm other': `${E}]1337;SetMark${BEL}`, 'up and iterm': `${E}[9A${E}]1337;File=inline=1:${PNG}${BEL}`,
  'c1 csi': '\x9b1A', 'c1 osc': '\x9d0;x\x9c', 'backspace': 'abc\b\b\b', 'return': 'abc\rx', 'bell': BEL, 'vertical tab': '\x0b', 'form feed': '\x0c', 'shift out': '\x0e', 'delete': '\x7f', 'newline': 'a\nb',
  'nested': `${E}${E}[1A`, 'split': `${E}[${E}[1A1A`, 'unfinished csi': `${E}[12`, 'unfinished osc': `${E}]0;x`, 'lone': E, 'private color': `${E}[>4;1m`, 'color with control': `${E}[3\b1m`, 'swallowing': `${E}[1A text m`, 'intermediate': `${E}[1 q`, 'charset': `${E}(0`,
  'link with control': `${E}]8;;http://x${E}[1A${BEL}`, 'mark': `${E}_pi:c${BEL}`, 'mark end': `${E}_pi:/fc${BEL}`, 'mark with more': `${E}_pi:c;x${BEL}`,
};
/** Anything left besides colors, links and pi's own marks. @param {string} text */
const leftover = text => text.replace(/\x1b\[[0-9;:]*m/g, '').replace(/\x1b\]8;[^\x00-\x1f\x7f-\x9f]*(\x07|\x1b\\)/g, '').match(/[\x00-\x08\x0a-\x1f\x7f-\x9f]/g) ?? [];
// Call the same row preparation methods that pi uses, with its own receivers.
const main = /** @type {any} */ (new TuiMainScreen(/** @type {any} */ ({})));
const alt = /** @type {any} */ (new TuiAltScreen(/** @type {any} */ ({})));

test('no sequence that could redraw the screen or reach beyond it passes', () => {
  for (const [name, attack] of Object.entries(ATTACKS)) {
    for (const text of [attack, `before ${attack} after`, `${E}[31m${attack}${E}[0m`, attack + attack]) assert.deepEqual(leftover(cleanTerminalText(text)), [], name);
  }
  // Every byte sequence of one and two characters after an ESC.
  for (let a = 0; a < 256; a++) for (let b = 0; b < 256; b++) {
    const text = `x${E}${String.fromCharCode(a)}${String.fromCharCode(b)}1;2mA${E}\\`;
    assert.deepEqual(leftover(cleanTerminalText(text)), [], JSON.stringify(text));
  }
});

test('cleaning twice changes nothing, and never makes a line wider', () => {
  for (const [name, attack] of Object.entries(ATTACKS)) {
    const text = `before ${attack} after ${E}]${attack}`, once = cleanTerminalText(text);
    assert.equal(cleanTerminalText(once), once, name);
    assert.ok(visibleWidth(once) <= visibleWidth(text), name);
  }
});

test('colors, links, tabs and ordinary text come through unchanged', () => {
  for (const text of ['plain', 'é 漢字 👩‍💻 \u202eabc', `${E}[1;38;2;1;2;3mred${E}[0m`, `${E}[4:3mcurly${E}[m`, hyperlink('text', 'https://example.org/a?b=c'), `${E}]8;;https://example.org${E}\\x${E}]8;;${E}\\`, 'a\tb']) {
    assert.equal(cleanTerminalText(text), text);
  }
  assert.equal(cleanTerminalText('a\nb\r\n', true), 'a\nb\n');
});

test('pi\'s own components: model text, tool headers and questions are clean once drawn', () => {
  const attack = Object.values(ATTACKS).filter(value => !value.includes('\n')).join('|');
  const context = /** @type {any} */ ({ cwd: '/x', args: {}, state: {}, invalidate() {}, expanded: true, isPartial: false, argsComplete: false, isError: false, toolCallId: 'x', executionStarted: true, outputPad: 1 });
  const header = (/** @type {any} */ tool, /** @type {any} */ args) => tool.renderCall(args, theme, { ...context, state: {}, args }).render(100);
  /** @type {Record<string, readonly string[]>} */
  const before = {
    text: new Text(attack, 1, 0).render(100),
    markdown: new Markdown(attack + '\n\n`' + attack + '`\n\n```\n' + attack + '\n```', 1, 0, getMarkdownTheme()).render(100),
    read: header(createReadToolDefinition('/x'), { path: attack }),
    write: header(createWriteToolDefinition('/x'), { path: attack, content: attack }),
    edit: header(createEditToolDefinition('/x'), { path: attack, edits: [{ oldText: attack, newText: 'x' }] }),
    bash: header(createBashToolDefinition('/x'), { command: attack }),
    question: new ExtensionSelectorComponent(`Allow write: ${attack}`, ['Abort', attack], () => {}, () => {}).render(100),
  };
  for (const [name, lines] of Object.entries(before)) {
    assert.ok(leftover(lines.join('')).length, `${name} lets escape sequences through, or this test shows nothing`);
    const rows = new Set();
    assert.deepEqual(leftover(lines.map((line, i) => main.prepareLine(line, i, rows)).join('')), [], name);
    assert.deepEqual(leftover(alt.applyLineResets([...lines]).join('')), [], name);
  }
});

test('an image pi shows still comes through, and only that image', () => {
  for (const kind of /** @type {const} */ (['kitty', 'iterm2'])) {
    setCapabilities(/** @type {any} */ ({ images: kind, trueColor: true, hyperlinks: true }));
    try {
      for (const data of [PNG, PNG.slice(0, -4) + 'A'.repeat(9000) + 'AAAA']) {
        const lines = new Image(data, 'image/png', { fallbackColor: (/** @type {string} */ text) => text }, { maxWidthCells: 20 }, { widthPx: 100, heightPx: 100 }).render(40);
        assert.equal(lines.map(line => cleanTerminalText(line)).join(), lines.join(), kind);
        const own = lines.find(line => line.includes(E)) ?? '';
        assert.ok(own, kind);
        assert.deepEqual(leftover(cleanTerminalText(`${own}${ATTACKS['cursor up']}`).replace(own, '')), []);
      }
      for (const name of /** @type {const} */ (['kitty', 'kitty, no id', 'kitty part', 'iterm', 'up and iterm'])) assert.deepEqual(leftover(cleanTerminalText(ATTACKS[name])), [], name);
    } finally { resetCapabilitiesCache(); }
  }
});

test('pi filters both screens, including cached rows and the document printed on exit', () => {
  for (const Screen of [TuiMainScreen, TuiAltScreen]) {
    let output = '';
    const terminal = { columns: 60, rows: 1, hideCursor() {}, write(/** @type {string} */ data) { output += data; } };
    const screen = /** @type {any} */ (new Screen(/** @type {any} */ (terminal)));
    screen.stopped = false;
    screen.altScreenActive = true;
    const lines = [`first${ATTACKS.title}row`, `last${ATTACKS.clipboard}row`];
    screen.children.push({ render: () => lines });
    screen.doRender();
    assert.match(output, /lastrow/);
    assert.ok(!output.includes(ATTACKS.title) && !output.includes(ATTACKS.clipboard));
    if (Screen === TuiMainScreen) {
      assert.match(output, /firstrow/);
      assert.deepEqual(screen.prepareFrame(60, 1).lines, ['firstrow', 'lastrow']);
    } else {
      output = '';
      screen.afterTerminalStop({});
      assert.match(output, /firstrow/);
      assert.match(output, /lastrow/);
    }
  }
});

test('pi must support both screen filters and image tracking to start', () => {
  assert.throws(() => enforceTerminalPolicy(class {}, TuiAltScreen, Image), /incompatible Pi runtime/);
  assert.throws(() => enforceTerminalPolicy(TuiMainScreen, class {}, Image), /incompatible Pi runtime/);
  assert.throws(() => enforceTerminalPolicy(TuiMainScreen, TuiAltScreen, class {}), /incompatible Pi runtime/);
});

test('print mode: a terminal gets clean text, a file or pipe gets the bytes', () => {
  /** @type {string[]} */
  let written = [];
  const out = (/** @type {boolean} */ isTTY) => /** @type {any} */ ({ isTTY, write: (/** @type {string} */ text) => { written.push(text); return true; } });
  const terminal = out(true), file = out(false);
  cleanPrintOutput(terminal); cleanPrintOutput(file);
  for (const stream of [terminal, file]) stream.write(`answer${ATTACKS.clipboard}\n${E}[32mok${E}[0m\n`);
  assert.deepEqual(written, [`answer\n${E}[32mok${E}[0m\n`, `answer${ATTACKS.clipboard}\n${E}[32mok${E}[0m\n`]);
});

test('bytes and other encodings printed to a terminal are cleaned like text; callbacks still run', () => {
  /** @type {any[][]} */
  const written = [];
  const terminal = /** @type {any} */ ({ isTTY: true, write: (/** @type {any[]} */ ...args) => { written.push(args); const last = args.at(-1); if (typeof last === "function") last(); return true; } });
  cleanPrintOutput(terminal);
  let called = 0;
  terminal.write(Buffer.from(`a${ATTACKS.clipboard}b`));
  terminal.write(new TextEncoder().encode(`c${ATTACKS.title}d`));
  terminal.write(Buffer.from(`e${ATTACKS.clipboard}f`).toString('base64'), 'base64');
  terminal.write(`g${ATTACKS.title}h\n`, 'utf8', () => { called++; });
  terminal.write(`i${ATTACKS.title}j`, () => { called++; });
  assert.deepEqual(written.map(args => args[0]), ['ab', 'cd', 'ef', 'gh\n', 'ij']);
  assert.equal(called, 2);
});

test('a long text of unfinished sequences takes no time to speak of', () => {
  for (const start of [`${E}]`, `${E}_`, `${E}[`, E, `${E}]${E}[`, `${E}[1A${E}]1337;File=`, `${E}P`]) {
    const begin = performance.now();
    cleanTerminalText(start.repeat(40000), true);
    assert.ok(performance.now() - begin < 1500, JSON.stringify(start));
  }
});

test('cached iTerm2 renders skip hashing until resize or eviction, with both cache limits enforced', t => {
  setCapabilities(/** @type {any} */ ({ images: 'iterm2', trueColor: true, hyperlinks: true }));
  const hashes = t.mock.method(Object.getPrototypeOf(createHash('sha256')), 'update');
  const make = (/** @type {string} */ data) => new Image(data, 'image/png',
    { fallbackColor: (/** @type {string} */ text) => text }, {}, { widthPx: 800, heightPx: 600 });
  try {
    const image = make('B'.repeat(3e6));
    const line = (/** @type {number} */ width) => image.render(width).find(part => part.includes(E)) ?? '';
    const original = line(40);
    assert.ok(original.includes('1337;File='));
    for (let i = 0; i < 50; i++) assert.equal(cleanTerminalText(line(40)), original);
    assert.equal(hashes.mock.callCount(), 1);
    assert.notEqual(line(20), original);
    assert.equal(hashes.mock.callCount(), 2);
    for (const [count, size] of [[6, 3e6], [65, 24]]) {
      for (let i = 0; i < count; i++) make('C'.repeat(size) + i).render(40);
      const before = hashes.mock.callCount();
      assert.equal(cleanTerminalText(original), original, 'eviction still permits the approved image');
      assert.equal(hashes.mock.callCount(), before + 1, 'cleaner had to verify the digest again');
      assert.equal(line(40), original);
      assert.equal(hashes.mock.callCount(), before + 2, 'renderer repopulated the cache');
      assert.equal(cleanTerminalText(line(40)), original);
      assert.equal(hashes.mock.callCount(), before + 2);
    }
    const mixed = cleanTerminalText(original + ATTACKS['cursor up']);
    assert.ok(mixed.startsWith(original));
    assert.deepEqual(leftover(mixed.slice(original.length)), []);
  } finally { resetCapabilitiesCache(); }
});

test('a Kitty image is not parsed again at every redraw', () => {
  setCapabilities(/** @type {any} */ ({ images: 'kitty', trueColor: true, hyperlinks: true }));
  try {
    const image = new Image('A'.repeat(3e6), 'image/png', { fallbackColor: (/** @type {string} */ text) => text }, {}, { widthPx: 100, heightPx: 100 });
    const line = image.render(40)[0];
    assert.ok(line.includes(E));
    const begin = performance.now();
    for (let i = 0; i < 200; i++) assert.equal(cleanTerminalText(image.render(40)[0]), line);
    assert.ok(performance.now() - begin < 500);
  } finally { resetCapabilitiesCache(); }
});
