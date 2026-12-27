import { visible } from './display.mjs';

const once = 'Allow once', session = 'Allow later fast-forwards to this branch in this chat';
const inspect = 'Review commits', diff = 'Review net diff', back = 'Back to approval';

/** Keep subjects, paths and patch text out of every button. Only validated
 * object IDs and our own numbers appear in the selection list.
 * @param {import('@earendil-works/pi-coding-agent').ExtensionContext} ctx
 * @param {import('./git-remote.mjs').Review} request @param {AbortSignal} signal
 * @returns {Promise<import('./git-remote.mjs').Decision>} */
export async function review(ctx, { action, target, commits, commit, diff: patch }, signal) {
  const { host, path, branch, head, old } = target;
  const destination = `${host}/${path} · origin/${branch} · SSH`;
  const title = action === 'fetch'
    ? `Fetch ${destination}?\nDownload this branch and update its tracking ref only. No merge.`
    : `Push ${destination}?\n${old ? 'Expected ' + old : 'Create only if absent'}\nNew tip  ${head} · ${commits.length} ${commits.length === 1 ? 'commit' : 'commits'}\n` +
      'Includes committed history, even files later deleted. Project hooks, including pre-push checks, will not run.';
  const options = action === 'fetch' ? ['Cancel', once] : ['Cancel', inspect, diff, once, ...(old ? [session] : [])];
  /** @param {string} prompt @param {string[]} choices */
  const choose = (prompt, choices) => ctx.ui.select(prompt, choices, { signal, blockedKind: 'permission' });

  /** @param {string} label @param {() => Promise<string>} read @param {string} [toggle] */
  async function pages(label, read, toggle) {
    let text;
    try { text = await read(); }
    catch { text = 'Unavailable or too large. Review in your terminal before approving.'; }
    const rows = text ? text.replace(/\n$/, '').split('\n') :
      [toggle ? 'No file changes in this commit.' : 'No net changes. Review commits for earlier changes.'];
    const lines = rows.flatMap(row => visible(row).match(/.{1,76}/gu) ?? ['']);
    for (let i = 0; !signal.aborted;) {
      const nav = await choose(`${label} · lines ${i + 1}–${Math.min(lines.length, i + 10)} of ${lines.length}\n` +
        lines.slice(i, i + 10).map(line => '│ ' + line).join('\n'),
      [toggle ? 'Back to commits' : back, ...(toggle ? [toggle] : []), ...(i + 10 < lines.length ? ['Next'] : []), ...(i ? ['Previous'] : [])]);
      if (nav === 'Next') i += 10;
      else if (nav === 'Previous') i -= 10;
      else return !!toggle && nav === toggle;
    }
    return false;
  }

  async function browse() {
    for (let i = 0; !signal.aborted;) {
      const page = commits.slice(i, i + 5);
      const open = page.map((row, j) => `Commit ${i + j + 1} · ${row.slice(0, 12)}`);
      const rows = page.map((row, j) => {
        const subject = visible(row.slice(41)).replaceAll('\n', '\\n');
        return `│ ${i + j + 1}  ${row.slice(0, 12)}  ${subject.length > 54 ? subject.slice(0, 53) + '…' : subject}`;
      });
      const nav = await choose(`Outgoing commits · ${i + 1}–${i + page.length} of ${commits.length}\n${rows.join('\n')}`,
        [back, ...open, ...(i + 5 < commits.length ? ['Next'] : []), ...(i ? ['Previous'] : [])]);
      if (nav === 'Next') i += 5;
      else if (nav === 'Previous') i -= 5;
      else {
        const index = nav ? open.indexOf(nav) : -1;
        if (index < 0 || signal.aborted) return;
        const id = page[index].slice(0, 40);
        let showPatch = false;
        while (!signal.aborted && await pages(`${id}\n${showPatch ? 'Commit diff' : 'Changed paths'} (each parent for merges)`,
          async () => {
            const text = await commit(id, showPatch);
            return showPatch ? text : text.replace(/^([A-Z])\t/gm, '$1  ');
          }, showPatch ? 'Show paths' : 'Show commit diff')) showPatch = !showPatch;
      }
    }
  }

  while (!signal.aborted) {
    const choice = await choose(title, options);
    if (signal.aborted) return 'cancel';
    if (choice === once) return 'once';
    if (choice === session && options.includes(session)) return 'session';
    if (action !== 'push') return 'cancel';
    if (choice === inspect) await browse();
    else if (choice === diff) await pages(diff, patch);
    else return 'cancel';
  }
  return 'cancel';
}
