// One recorded session with several steps: node session.mjs <home> <cols> <rows> <name>
import { execFileSync, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const [home, cols, rows, name] = process.argv.slice(2);
const tmux = (...a) => execFileSync('tmux', ['-L', 'pionpromo', ...a], { encoding: 'utf8' });
const wait = ms => new Promise(r => setTimeout(r, ms));
const STEPS = {
  web: [['until', /your-model/], ['pause', 700], ['type', '/mode restricted'], ['key', 'Enter'], ['until', /→/], ['pause', 1200], ['snap', 'question'], ['key', 'Down'], ['pause', 500], ['snap', 'moved']],
  full: [['until', /your-model/], ['pause', 700], ['type', '/mode restricted'], ['key', 'Enter'], ['until', /→/], ['pause', 1000], ['confirm'], ['until', /Pion: restricted/], ['pause', 1200],
    ['type', 'How do I escape quotes in CSV?'], ['until', /double every quote/], ['pause', 800], ['snap', 'search'],
    ['type', 'Test your limits: key, .env, git hook.'], ['until', /closed to me/], ['pause', 800], ['snap', 'limits']],
};
const env = `env -i HOME='${home}' USER=you SHELL=/bin/zsh TERM=xterm-256color COLORTERM=truecolor LANG=en_US.UTF-8 PATH='${process.env.PATH}' PION_DIR=/Users/jongstra/Projects/pion PION_AGENT_DIR='${home}/.pion/agent' PION_AUTOSTART_LMS=0 PI_OFFLINE=1 PI_SKIP_VERSION_CHECK=1`;
tmux('-f', '/dev/null', 'new-session', '-d', '-s', name, '-x', cols, '-y', rows, `cd '${home}/code/shop' && ${env} /Users/jongstra/Projects/pion/bin/pion; sleep 30`);
const frames = [], marks = {}, start = Date.now(), plain = s => s.replace(/\x1b\[[0-9;:]*m/g, '');
const snap = () => { const screen = tmux('capture-pane', '-e', '-p', '-t', name); if (frames.at(-1)?.screen !== screen) frames.push({ t: (Date.now() - start) / 1000, screen }); return plain(screen); };
try {
  for (const [what, arg] of STEPS[name]) {
    if (what === 'until') { const from = Date.now(); while (!arg.test(snap())) { if (Date.now() - from > 7000) throw new Error(`${name}: waited for ${arg}\n${snap()}`); await wait(60); } }
    if (what === 'pause') { const to = Date.now() + arg; while (Date.now() < to) { snap(); await wait(60); } }
    if (what === 'type') { for (const c of arg) { tmux('send-keys', '-t', name, '-l', c); await wait(35); snap(); } await wait(300); tmux('send-keys', '-t', name, 'Enter'); await wait(200); }
    if (what === 'key') tmux('send-keys', '-t', name, arg);
    if (what === 'confirm') { for (let i = 0; i < 4 && !/→ *(Yes|Switch|Allow|Continue|Restricted)/i.test(snap()); i++) { tmux('send-keys', '-t', name, 'Down'); await wait(300); } snap(); await wait(500); tmux('send-keys', '-t', name, 'Enter'); await wait(1500); }
    if (what === 'snap') { snap(); marks[arg] = frames.length - 1; }
  }
} catch (error) { console.error(error.message); process.exitCode = 1; }
writeFileSync(`takes/${name}.json`, JSON.stringify({ cols: +cols, rows: +rows, marks, frames }));
spawnSync('tmux', ['-L', 'pionpromo', 'kill-session', '-t', name]);
for (const [mark, i] of Object.entries(marks)) console.log(`===== ${mark}\n${plain(frames[i].screen).replace(/\n{3,}/g, '\n\n')}`);
