/** Split a human command line without shell expansion or evaluation. @param {string} text */
export function parseArguments(text) {
  const args = [];
  let token = '', quote = '', escaped = false, started = false;
  for (const char of text) {
    if (escaped) { token += char; escaped = false; started = true; continue; }
    if (char === '\\' && quote !== "'") { escaped = true; started = true; continue; }
    if (quote) { if (char === quote) quote = ''; else token += char; continue; }
    if (char === '"' || char === "'") { quote = char; started = true; }
    else if (/\s/.test(char)) { if (started) { args.push(token); token = ''; started = false; } }
    else { token += char; started = true; }
  }
  if (quote || escaped) throw new Error('Unclosed quote or trailing escape in arguments.');
  if (started) args.push(token);
  return args;
}
