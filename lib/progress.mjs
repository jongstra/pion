// Keep diagnostics and ordinary CR/CRLF output intact. Only drop intermediate
// percent bars on the same line for the same advancing task.
const bar = /^([\w .:/-]{1,60})\[[#=>. ░▒▓█-]{3,100}\] *(100|\d{1,2})% *$/u;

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

/** @param {string} text */
export function compactProgress(text) {
  if (!/\r(?!\n)/.test(text)) return text;
  return text.split(/(\r?\n)/).map((part, i) => i % 2 ? part : collapse(part)).join('');
}
