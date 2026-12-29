// Small facts for the terminal and saved sessions. The model still gets the
// original text, including the status of each worker in a batch.
import type { Report } from './subagent-worker.ts';

export const taskState = (r: Report) => r.skipped ? 'skipped' : r.error ? 'failed' : r.stopped ? 'stopped early' : 'OK';
type TaskState = ReturnType<typeof taskState>;
export type ToolStatus = {
  tasks?: TaskState[], pageTruncated?: boolean, imageOmitted?: boolean,
  search?: { truncated: boolean, incomplete?: boolean },
};
export const toolDetails = (pion: ToolStatus) => ({ pion });

// Older sessions have only the first line. Accept the exact numbered batch
// header, never status-like text in a worker's report.
function savedTasks(text: string) {
  if (text.startsWith('Task 1: [Stopped early. The task may be unfinished.]')) return ['stopped early'];
  const line = text.slice(0, 512).split('\n', 1)[0];
  const parts = line.split(', ');
  if (parts.length < 2 || !parts.every((part, i) => part.startsWith(`Task ${i + 1} `) &&
      /^Task \d+ (?:OK|failed|skipped|stopped early)$/.test(part))) return;
  return parts.map(part => part.replace(/^Task \d+ /, ''));
}

export function incompleteTask(status: ToolStatus | undefined, blocks: string[]) {
  const tasks = status?.tasks ?? savedTasks(blocks[0] ?? '');
  if (!Array.isArray(tasks)) return;
  const priority = ['failed', 'stopped early', 'skipped'];
  for (const state of priority) {
    const index = tasks.indexOf(state);
    if (index < 0) continue;
    const task = `Task ${index + 1}`;
    const failure = state === 'failed' && blocks.find(block => block.startsWith(task + ': Failed.'));
    const counts = [failure || `${task} ${state}`];
    for (const other of [...priority, 'OK']) {
      const n = tasks.filter(task => task === other).length - Number(other === state);
      if (n) counts.push(`${n} ${other === 'OK' ? 'completed' : other === state ? 'more ' + other : other}`);
    }
    return counts.join(' · ');
  }
}

// Pi reports the continuation offset in text only. Cross-check it with the
// requested range or Pi's actual output count before excluding the footer.
export function readPage(text: string, args: Record<string, unknown>, outputLines?: number) {
  const start = Number(args.offset) || 1;
  const tail = text.slice(-180);
  if (outputLines !== undefined) {
    const shown = /\n\n\[Showing lines (\d+)-(\d+) of (\d+)(?: \([^)]+ limit\))?\. Use offset=(\d+) to continue\.\]$/.exec(tail);
    if (shown && +shown[1] === start && +shown[2] + 1 === +shown[4] && +shown[4] === start + outputLines)
      return { lines: outputLines, more: +shown[3] - +shown[2] };
  } else if (typeof args.limit === 'number') {
    const page = /\n\n\[(\d+) more lines in file\. Use offset=(\d+) to continue\.\]$/.exec(tail);
    if (page && +page[2] === start + args.limit && text.split('\n').length === args.limit + 2)
      return { lines: args.limit, more: +page[1] };
  }
}

// Pi draws tool_execution_end before message_end applies the shared budget.
// The events share the content array. Invalidate just that live image row,
// without retaining the component or changing the original tool result.
const key = Symbol.for('pion.imageRows');
type Row = { invalidate(): void };
type ImageRows = WeakMap<object, WeakRef<Row> | true>;
const images: ImageRows = (globalThis as typeof globalThis & { [key]?: ImageRows })[key] ??= new WeakMap();
export function imageOmitted(content: object) {
  const row = images.get(content);
  images.set(content, true);
  if (row && row !== true) row.deref()?.invalidate();
}
export function watchImage(content: object, row: Row) {
  if (images.get(content) === true) return true;
  images.set(content, new WeakRef(row));
  return false;
}
