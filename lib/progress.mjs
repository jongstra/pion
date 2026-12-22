// Only drop intermediate frames for the same advancing task.
const bar = /^([\w .:/-]{1,60})\[[#=>. ░▒▓█-]{3,100}\] *(100|\d{1,2})% *$/u;
const MIN_REPEAT_CHARS = 128;

/** @param {string} line */
function collapse(line) {
  const frames = line.split('\r');
  if (frames.length < 3) return line;
  let previous = -1, label;
  for (const frame of frames) {
    const match = bar.exec(frame);
    if (!match || (label !== undefined && label !== match[1]) || Number(match[2]) < previous) return line;
    label = match[1];
    previous = Number(match[2]);
  }
  return frames[frames.length - 1];
}

// Compare the raw lines before collapsing progress bars. Two different runs
// can finish on the same frame. Keep the line endings and any partial redraws.
/** @param {string} text */
function compactRepeats(text) {
  if (text.length < MIN_REPEAT_CHARS || !text.includes('\n')) return text;
  const lines = text.split('\n'), result = [];
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    let end = i + 1;
    while (end < lines.length && lines[end] === line) end++;
    const count = end - i;
    const cr = line.endsWith('\r') && end < lines.length ? '\r' : '';
    const body = cr ? line.slice(0, -1) : line;
    // Leave small runs, blank lines and terminal controls alone.
    if (count >= 3 && (count - 1) * (line.length + 1) >= MIN_REPEAT_CHARS &&
        /\S/.test(body) && !/[\x00-\x1f\x7f-\x9f\uFFFD]/.test(body)) {
      result.push(line, `[Pion: ${count} identical lines total, including the one above]` + cr);
    } else {
      for (let j = i; j < end; j++) result.push(line);
    }
    i = end;
  }
  return result.join('\n');
}

/** @param {string} text */
export function compactShellOutput(text) {
  text = compactRepeats(text);
  if (!/\r(?!\n)/.test(text)) return text;
  return text.split(/(\r?\n)/).map((part, i) => i % 2 ? part : collapse(part)).join('');
}
