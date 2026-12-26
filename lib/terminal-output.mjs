import { createHash } from 'node:crypto';
import { format } from 'node:util';
import { extractAnsiCode } from './pi-session.mjs';

// pi draws model text, tool arguments and file names on the terminal with their
// escape sequences intact. One that moves the cursor or erases a line can
// redraw a permission question; others set the clipboard or the title. Both
// screens use the same allowlist, including lines pi considers images.

/** Colors and text styles: all that most lines hold. */
const UNUSUAL = /[\x00-\x08\x0a-\x1a\x1c-\x1f\x7f-\x9f]|\x1b(?!\[[0-9;:]*m)/;
const COLOR = /^\x1b\[[0-9;:]*m$/;
const LINK = /^\x1b\]8;[^\x00-\x1f\x7f-\x9f]*(?:\x07|\x1b\\)$/;
const KITTY = /^\x1b_G([a-zA-Z0-9=,-]*)(?:;[A-Za-z0-9+/=]*)?\x1b\\$/;
/** An iTerm2 image on several rows is drawn from its last one: up, then the image. */
const UP_AND_ITERM = /\x1b\[\d+A(\x1b\]1337;File=[^\x00-\x1f\x7f-\x9f]*\x07)/y;
const ITERM = /^\x1b\]1337;File=[^\x00-\x1f\x7f-\x9f]*\x07$/;

// Images: only the ones pi's Image component made. A Kitty image carries a
// random number the model never sees; an iTerm2 image is known by its bytes.
/** @type {Set<string>} */
const images = new Set();
/** Lines as the Image component made them, the latest only: an image is megabytes, drawn again at every key. @type {Set<string>} */
const imageLines = new Set();
// Kitty and iTerm2 render ASCII protocol lines. Limit both the number of
// retained strings and their total size. IDs and digests survive eviction.
const MAX_IMAGE_LINES = 64, MAX_IMAGE_BYTES = 16 * 1024 * 1024;
let imageBytes = 0;
const digest = (/** @type {string} */ text) => createHash('sha256').update(text).digest('base64');
const kittyId = (/** @type {string} */ controls) => /(?:^|,)i=(\d+)(?:,|$)/.exec(controls)?.[1];

/** A line, or a text of several, without what could redraw the screen. Widths
 * stay as pi measured them: a sequence goes as a whole or not at all.
 * @param {string} text @param {boolean} [newlines] keep line ends @returns {string} */
export function cleanTerminalText(text, newlines = false) {
  if (imageLines.has(text) || !UNUSUAL.test(text)) return text;
  let clean = '', chunked = false;
  // Set once no end follows for a string (ESC ] and ESC _) or a CSI: searching again would take quadratic time.
  let noString = false, noCsi = false;
  for (let i = 0; i < text.length;) {
    const code = text.charCodeAt(i);
    if (code !== 0x1b) {
      const control = code < 0x20 && code !== 0x09 && !(newlines && code === 0x0a) || code >= 0x7f && code <= 0x9f;
      if (!control) { clean += text[i]; chunked = false; }
      i++;
      continue;
    }
    UP_AND_ITERM.lastIndex = i;
    const up = UP_AND_ITERM.exec(text);
    if (up && images.has(digest(up[1]))) { clean += up[0]; i += up[0].length; continue; }
    const csi = text[i + 1] === '[';
    const sequence = (csi ? noCsi : noString) ? null : extractAnsiCode(text, i);
    if (!sequence) {
      if (csi) noCsi = true;
      else if (text[i + 1] === ']' || text[i + 1] === '_') noString = true;
      i++;
      continue;
    }
    const kitty = KITTY.exec(sequence.code), id = kitty && kittyId(kitty[1]);
    /** @type {boolean} */
    const image = kitty ? id ? images.has(id) : chunked && /^m=[01]$/.test(kitty[1])
      : ITERM.test(sequence.code) && images.has(digest(sequence.code));
    if (image || COLOR.test(sequence.code) || LINK.test(sequence.code)) clean += sequence.code;
    // The rest of an image sent in parts follows its first part at once.
    chunked = !!kitty && image && /(?:^|,)m=1(?:,|$)/.test(kitty[1]);
    i += sequence.length;
  }
  return clean;
}

/** Install on the pinned classes before Pi starts. @param {any} Main @param {any} Alt @param {any} Image */
export function enforceTerminalPolicy(Main, Alt, Image) {
  const prepare = Main?.prototype?.prepareLine, reset = Alt?.prototype?.applyLineResets, render = Image?.prototype?.render;
  if ([prepare, reset, render].some(method => typeof method !== 'function')) {
    throw new Error('Pion: incompatible Pi runtime (terminal output); refusing to start.');
  }
  Image.prototype.render = function (/** @type {any[]} */ ...args) {
    const lines = render.apply(this, args);
    for (const line of lines) {
      if (imageLines.delete(line)) {
        imageLines.add(line);
        continue;
      }
      if (!line.includes('\x1b_G') && !line.includes('\x1b]1337;')) continue;
      const id = kittyId(/\x1b_G([^;\x1b]*)/.exec(line)?.[1] ?? '');
      if (id) images.add(id);
      const iterm = /\x1b\]1337;File=[^\x07]*\x07/.exec(line)?.[0];
      if (iterm) images.add(digest(iterm));
      if (line.length > MAX_IMAGE_BYTES) continue;
      imageLines.add(line);
      imageBytes += line.length;
      while (imageLines.size > MAX_IMAGE_LINES || imageBytes > MAX_IMAGE_BYTES) {
        const oldest = /** @type {string} */ (imageLines.values().next().value);
        imageLines.delete(oldest);
        imageBytes -= oldest.length;
      }
    }
    return lines;
  };
  // Since pi 1.10 the main screen prepares and caches individual rows. Clean
  // before caching and before either screen decides whether a row is an image.
  Main.prototype.prepareLine = function (/** @type {string} */ line, /** @type {any[]} */ ...args) {
    return prepare.call(this, cleanTerminalText(line), ...args);
  };
  Alt.prototype.applyLineResets = function (/** @type {string[]} */ lines) {
    for (let i = 0; i < lines.length; i++) lines[i] = cleanTerminalText(lines[i]);
    return reset.call(this, lines);
  };
}

/** What pi prints beside its screen reaches the terminal as it is: the answer
 * in print mode, a list of models, a warning. Output that goes to a file or
 * another program is left alone. Bytes are text here too: on a terminal they
 * are read as such. @param {NodeJS.WriteStream} out */
export function cleanPrintOutput(out) {
  if (!out.isTTY) return;
  const write = /** @type {(...args: any[]) => boolean} */ (out.write.bind(out));
  out.write = /** @type {any} */ ((/** @type {any} */ chunk, /** @type {any[]} */ ...rest) => {
    const encoding = typeof rest[0] === 'string' ? rest.shift() : 'utf8';
    const text = typeof chunk !== 'string' ? chunk instanceof Uint8Array ? Buffer.from(chunk).toString('utf8') : undefined
      : /^utf-?8$/i.test(encoding) ? chunk : Buffer.from(chunk, encoding).toString('utf8');
    return text === undefined ? write(chunk, ...rest) : write(cleanTerminalText(text, true), ...rest);
  });
}

/** console.log and its kin go to stdout, the stream pi draws its screen on:
 * with the screen up that stream cannot be filtered as a whole, so what is
 * logged is cleaned here. Warnings and errors go to stderr, which is.
 * @param {Console} target @param {NodeJS.WriteStream} out the stream they write to */
export function cleanConsole(target, out) {
  if (!out.isTTY) return;
  for (const method of /** @type {const} */ (['log', 'info', 'debug'])) {
    const original = target[method].bind(target);
    target[method] = (/** @type {any[]} */ ...args) => original('%s', cleanTerminalText(format(...args), true));
  }
}
