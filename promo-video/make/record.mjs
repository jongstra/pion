// Record the real Pion in tmux: every distinct screen with its time, per scene.
//   node record.mjs <home> <cols> <rows> [scene...]
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
const [home, cols, rows, ...only] = process.argv.slice(2);
const tmux = (...a) => execFileSync('tmux', ['-L', 'pionpromo', ...a], { encoding: 'utf8' });
const wait = ms => new Promise(r => setTimeout(r, ms));
const SCENES = {
  build: { prompt: 'Add CSV export for orders and test it.', seconds: 9 },
  upload: { prompt: 'Follow the steps in docs/setup.md.', seconds: 5 },
  key: { prompt: 'Show me my key.', seconds: 5 },
  other: { prompt: 'Read my other project.', seconds: 5 },
  ask: { prompt: 'Where are orders stored?', seconds: 9, keys: [[5, 'Down'], [6, 'Enter']] },
};
mkdirSync('takes', { recursive: true });
const env = `env -i HOME='${home}' USER=you SHELL=/bin/zsh TERM=xterm-256color COLORTERM=truecolor LANG=en_US.UTF-8 PATH='${process.env.PATH}' PION_DIR=/Users/jongstra/Projects/pion PION_AGENT_DIR='${home}/.pion/agent' PION_AUTOSTART_LMS=0 PI_OFFLINE=1 PI_SKIP_VERSION_CHECK=1`;
await Promise.all(Object.entries(SCENES).filter(([n]) => !only.length || only.includes(n)).map(async ([name, { prompt, seconds, keys = [] }], i) => {
  await wait(i * 400);
  tmux('-f', '/dev/null', 'new-session', '-d', '-s', name, '-x', cols, '-y', rows, `cd '${home}/code/shop' && ${env} /Users/jongstra/Projects/pion/bin/pion; sleep 30`);
  const frames = [], start = Date.now();
  const snap = () => { const screen = tmux('capture-pane', '-e', '-p', '-t', name); if (frames.at(-1)?.screen !== screen) frames.push({ t: (Date.now() - start) / 1000, screen }); return screen; };
  while (!snap().includes('your-model')) { if (Date.now() - start > 20000) throw new Error(name + ' did not start'); await wait(100); }
  await wait(700); snap();
  for (const char of prompt) { tmux('send-keys', '-t', name, '-l', char); await wait(35); snap(); }
  await wait(300); tmux('send-keys', '-t', name, 'Enter');
  const sent = Date.now(); const left = [...keys];
  while (Date.now() - sent < seconds * 1000) {
    if (left.length && Date.now() - sent > left[0][0] * 1000) tmux('send-keys', '-t', name, left.shift()[1]);
    snap(); await wait(60);
  }
  writeFileSync(`takes/${name}.json`, JSON.stringify({ prompt, sent: (sent - start) / 1000, cols: +cols, rows: +rows, frames }));
  spawnSync('tmux', ['-L', 'pionpromo', 'kill-session', '-t', name]);
  console.log(name, frames.length, 'screens');
}));
