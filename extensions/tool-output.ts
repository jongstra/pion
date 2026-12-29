// Pi owns per-call mouse expansion, Ctrl+O and the saved result. A self-rendered
// box keeps its theme colors without the extra blank lines around each call.
import { renderDiff, type Theme, type ToolRenderers } from '@earendil-works/pi-coding-agent';
import { Box, Text, getCapabilities, hyperlink, stripTerminalSequences, truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import { pathToFileURL } from 'node:url';
import { visible } from '../lib/display.mjs';
import { SEARCH_TOOLS } from '../lib/guard.mjs';
import { normalizeToolPath, toolPath } from '../lib/paths.mjs';
import { savedImageOmission } from '../lib/read-guard.mjs';
import { FAILURE_NOTE, LISTING_TRUNCATED, OUTPUT_TRIMMED, SEARCH_INCOMPLETE, SEARCH_TRUNCATED, WEB_TRUNCATED } from '../lib/tool-notices.mjs';
import { incompleteTask, readPage, watchImage, type ToolStatus } from './tool-status.ts';

type Context = Parameters<NonNullable<ToolRenderers['renderCall']>>[2];
const string = (value: unknown) => typeof value === 'string' ? value : '';
const short = (text: string) => visible(text.slice(0, 512).replace(/\s+/g, ' ').trim());
const count = (n: number, unit: string) => n.toLocaleString() + ' ' + unit + (n === 1 ? '' : 's');
const diffText = (text: string) => visible(text.replace(/\t/g, '   '));
const lineCount = (text: string) => text ? 1 + (text.match(/\n/g)?.length ?? 0) - Number(text.endsWith('\n')) : 0;

function box(theme: Theme, ctx: Context) {
  // The result supplies the final status after Pi has built the title.
  return new Box(ctx.outputPad, 0, text => theme.bg(ctx.isError ? 'toolErrorBg' :
    ctx.isPartial || ctx.state.warning ? 'toolPendingBg' : 'toolSuccessBg', text));
}

function header(name: string, args: Record<string, unknown>, theme: Theme, ctx: Context) {
  const { expanded, cwd } = ctx;
  const format = (text: string) => visible(expanded ? text : text.slice(0, 512).replace(/\n/g, ' ↵ '));
  let title = name, label = '';
  if (name === 'bash') {
    title = '$';
    label = format(string(args.command)) + (typeof args.timeout === 'number' ? ' (timeout ' + args.timeout + 's)' : '');
  } else if (name === 'web_fetch') {
    try {
      const url = new URL(string(args.url));
      url.username = url.password = '';
      label = format(expanded ? url.href : url.host + url.pathname);
    } catch { /* Still receiving the URL. */ }
  } else if (name === 'web_search') label = format(string(args.query));
  else if (name === 'git_remote') label = format(string(args.action));
  else if (name === 'subagent') {
    const tasks = Array.isArray(args.tasks) ? args.tasks.map(string) : [];
    label = (args.mode === 'work' ? 'work' : 'read') + ' · ' + count(tasks.length, 'task');
    if (expanded) label += tasks.map((task, i) => '\n' + (i + 1) + '. ' + visible(task)).join('');
    else if (tasks.length === 1) label += ' · ' + short(tasks[0]);
  } else {
    const path = toolPath(args) ?? (SEARCH_TOOLS.includes(name) ? '.' : '');
    let file = theme.fg('accent', format(path));
    // Resolve only the spelling. Never reopen or stat a path to draw its row.
    if (path && getCapabilities().hyperlinks) {
      try { file = hyperlink(file, pathToFileURL(normalizeToolPath(path, cwd)).href); }
      catch { /* A partial path can still be displayed. */ }
    }
    if (name === 'grep' || name === 'find') label = format(string(args.pattern)) + ' · ';
    label += file;
    if (name === 'read' && (args.offset || args.limit)) {
      const from = Number(args.offset) || 1;
      label += ':' + from + (Number(args.limit) > 0 ? '–' + (from + Number(args.limit) - 1) : '');
    }
    if (name === 'grep' && args.glob) label += ' · ' + format(string(args.glob));
    if (name !== 'read' && typeof args.limit === 'number') label += ' · limit ' + args.limit;
    if (expanded && name === 'grep') {
      if (args.literal) label += ' · literal';
      if (args.ignoreCase) label += ' · ignore case';
      if (typeof args.context === 'number') label += ' · context ' + args.context;
    }
  }
  return theme.fg('toolTitle', theme.bold((expanded ? '▾ ' : '▸ ') + title)) + ' ' + theme.fg('toolOutput', label);
}

// Pi asks every visible component for lines on each frame. Keep one width
// per component. A new result or new arguments create fresh components.
function cached(draw: (width: number) => readonly string[]) {
  let lastWidth = -1, lines: readonly string[] = [];
  return {
    render(width: number) {
      if (width !== lastWidth) {
        lines = draw(width);
        lastWidth = width;
      }
      return lines;
    },
    invalidate() { lastWidth = -1; },
  };
}

function brief(text: string) {
  return cached(width => [truncateToWidth(text, width, '…')]);
}

// Pi builds the call and result before drawing either. Share only presentation
// state between them. Never change the stored message.
function compactHeader(label: string, theme: Theme, ctx: Context) {
  const info = ctx.state.info = { text: '' };
  return cached(width => {
    const status = ctx.isPartial ? theme.fg('muted', '…') : ctx.isError ? theme.fg('error', '×') :
      ctx.state.warning ? theme.fg('warning', '⚠') : theme.fg('success', '✓');
    const right = info.text ? info.text + ' ' + status : status;
    const suffix = visibleWidth(right) + 15 < width ? ' ' + right : width > 6 ? ' ' + status : '';
    return [truncateToWidth(label, width - visibleWidth(suffix), '…', true) + suffix];
  });
}

function annotate(ctx: Context, text: string) {
  if (ctx.state.info) ctx.state.info.text = text;
}

// Count only changes in Pi's numbered diff. A one-line replacement in the
// middle of a file has up to eight unchanged context lines around it.
function editPreview(diff: string, theme: Theme, ctx: Context) {
  let added = 0, removed = 0, first = '';
  const changes = [];
  for (const match of diff.matchAll(/^([+-]) *\d+.*$/gm)) {
    if (match[1] === '+') added++;
    else removed++;
    if (!first || (added === 1 && match[1] === '+')) first = match[0];
    if (changes.length < 4) changes.push(match[0]);
  }
  if (!first) return brief(theme.fg('muted', 'Diff available'));
  annotate(ctx, theme.fg('toolDiffAdded', '+' + added) + ' ' + theme.fg('toolDiffRemoved', '−' + removed));
  const preview = theme.fg(first.startsWith('+') ? 'toolDiffAdded' : 'toolDiffRemoved', diffText(first.slice(0, 512)));
  if (added + removed > 4) return brief(preview);
  const small = diff.length <= 1024 && lineCount(diff) <= 4 ? diff : changes.join('\n');
  if (small.length > 1024) return brief(preview);
  const body = new Text(renderDiff(diffText(small)), 0, 0);
  return cached(width => {
    const lines = body.render(width);
    return lines.length <= 4 ? lines : [truncateToWidth(preview, width, '…')];
  });
}

function webPreview(name: string, text: string, theme: Theme, ctx: Context, partial: boolean) {
  const search = name === 'web_search';
  const start = text.slice(0, 256);
  const preview = short(search && !ctx.isError ? start.split('\n', 1)[0] : start) ||
    (ctx.isError ? 'Request failed' : 'Empty response');
  if (ctx.isError) return theme.fg('error', 'Error · ' + preview);
  const size = search ? count(text.match(/\nhttps?:\/\//gi)?.length ?? 0, 'result') : count(text.length, 'char');
  const key = ctx.keyText('app.tools.expand');
  const label = partial ? theme.fg('warning', 'Partial · ' + size) : theme.fg('success', size);
  return label + theme.fg('dim', key ? ' · ' + key + ' toggle all' : '') + theme.fg('toolOutput', ' · ' + preview);
}

// Keep diagnostics above the boilerplate exit status, even after long test logs.
function failure(text: string) {
  const lines = text.trim().split('\n');
  return lines.find(line => /^Task \d+: Failed\./.test(line)) ??
    lines.find(line => /^Command (?:aborted|timed out|terminated)/.test(line)) ??
    lines.find(line => /permission denied|access denied|blocked by|denied by|not allowed|sandbox unavailable/i.test(line)) ??
    lines.find(line => /(?:error\b|\b(?:fail(?:ed)?|fatal|exception|denied|not found|cannot|no such file)\b|^[✖×])/i.test(line)) ??
    lines.find(line => line.trim() && !/^Command exited with code /.test(line)) ?? 'Command failed';
}

function summary(name: string, text: string, theme: Theme, ctx: Context) {
  if (ctx.isError) {
    const exit = text.match(/Command exited with code (\d+)\s*$/)?.[1];
    return theme.fg('error', (exit ? 'Exit ' + exit : 'Error') + ' · ' + short(failure(text)));
  }
  if (ctx.isPartial || name === 'bash') {
    const tail = text.trimEnd();
    const last = tail.slice(tail.lastIndexOf('\n') + 1);
    if (!ctx.isPartial) {
      const elapsed = ctx.durationMs != null ? ' · ' + (ctx.durationMs / 1000).toFixed(1) + 's' : '';
      const size = text && text !== '(no output)' ? count(lineCount(text), 'line') : 'No output';
      annotate(ctx, theme.fg('muted', size + elapsed));
    }
    return last === '(no output)' ? '' : short(last);
  }
  if (name === 'subagent' || name === 'write') return short(text.split('\n', 1)[0]);
  if (text === '[text omitted]') return short(text);
  if (!text || text === 'No matches found' || text === '(empty)') return short(text);
  const n = lineCount(text);
  annotate(ctx, theme.fg('muted', name === 'ls' ? n === 1 ? '1 entry' : n + ' entries' : count(n, 'line')));
  return name === 'read' ? '' : short(text.split('\n', 1)[0]);
}

// Old chats only have the suffix. Prefer recorded status even when false:
// filenames may look like notices and a later budget can remove the suffix.
function searchNotes(name: string, text: string, status: ToolStatus['search']) {
  const notes: string[] = [];
  if (!SEARCH_TOOLS.includes(name)) return notes;
  if (text.endsWith(OUTPUT_TRIMMED)) text = text.slice(0, -OUTPUT_TRIMMED.length);
  const limit = name === 'ls' ? LISTING_TRUNCATED : SEARCH_TRUNCATED;
  if (status ? status.truncated : text.endsWith(limit)) {
    notes.push(limit);
    text = text.slice(0, -limit.length);
  }
  if (name !== 'ls' && (status ? status.incomplete : text.endsWith(SEARCH_INCOMPLETE))) notes.push(SEARCH_INCOMPLETE);
  return notes;
}

// Permission decisions are appended as separate blocks. Recognize only
// the tool's own inline markers, never arbitrary "[Pion: ...]" lines in
// a file, command log or fetched page. Expansion uses the original blocks.
function separateNotices(blocks: string[], name: string, error: boolean, partial: boolean, search: string[]) {
  const notices = new Set<string>();
  const output: string[] = [];
  for (const [index, raw] of blocks.entries()) {
    let text = name === 'bash' ? stripTerminalSequences(raw) : raw;
    const denial = error && /^Pion:/i.test(text) && (name !== 'bash' ||
      text.length <= 1024 && lineCount(text) <= 6 && !/\nCommand (?:exited|timed out|aborted|terminated)/.test(text));
    if (denial || (index > 0 && text.startsWith('\n[Pion: ') && text.endsWith(']'))) {
      notices.add(text.trim());
      continue;
    }
    if (error && text.includes(FAILURE_NOTE)) {
      notices.add(FAILURE_NOTE.trim());
      text = text.replace(FAILURE_NOTE, '');
    }
    const take = (note: string) => {
      if (!text.endsWith(note)) return;
      notices.add(note.trim());
      text = text.slice(0, -note.length);
    };
    take(OUTPUT_TRIMMED);
    if (index === 0) for (const note of search) {
      notices.add(note.trim());
      if (text.endsWith(note)) text = text.slice(0, -note.length);
    }
    if (partial && text.endsWith(WEB_TRUNCATED)) text = text.slice(0, -WEB_TRUNCATED.length);
    output.push(text);
  }
  return { notices, log: output.join('\n').trimEnd() };
}

export function toolRows(name: string, native?: ToolRenderers): ToolRenderers {
  const web = name === 'web_fetch' || name === 'web_search';
  return {
    renderShell: 'self',
    renderCall(args, theme, ctx) {
      ctx.state.warning = false;
      const row = box(theme, ctx);
      // Keep Pi's syntax highlighting on expanded writes. The edit renderer
      // must never run its own preflight file read, even during expansion.
      if (ctx.expanded && name === 'write' && native?.renderCall) {
        const content = native.renderCall(args, theme, { ...ctx, lastComponent: ctx.state.write });
        ctx.state.write = ctx.argsComplete ? undefined : content;
        row.addChild(content);
      } else {
        const title = header(name, (args ?? {}) as Record<string, unknown>, theme, ctx);
        row.addChild(ctx.expanded ? new Text(title, 0, 0) : compactHeader(title, theme, ctx));
      }
      return row;
    },
    renderResult(result, options, theme, ctx) {
      const row = box(theme, ctx);
      const full = (value: string) => row.addChild(new Text(value, 0, 0));
      const preview = (value: string) => row.addChild(brief(value));
      const { expanded } = options;
      const { isError } = ctx;
      const details = result.details;
      const blocks = result.content.flatMap(c => c.type === 'text' ? [string(c.text)] : []);
      const status: ToolStatus | undefined = details?.pion;
      const images = result.content.filter(c => c.type === 'image').length;
      const omitted = name === 'read' && (status?.imageOmitted ||
        (images ? watchImage(result.content, ctx) : savedImageOmission(blocks[0] ?? '')));
      const task = name === 'subagent' && incompleteTask(status, blocks);
      const partial = web && (status?.pageTruncated === true || (blocks[0] ?? '').endsWith('[Response truncated]'));
      const search = isError ? [] : searchNotes(name, blocks[0] ?? '', status?.search);
      ctx.state.warning = !!(omitted || task || partial || search.length || details?.imageUnsupportedByModel || blocks[0] === '[text omitted]');
      const diff = name === 'edit' && !isError && string(details?.diff);
      if (expanded && !diff) {
        if (omitted && images) full(theme.fg('warning', 'Image omitted · context limit'));
        if (native?.renderResult && ['read', 'bash', 'grep', 'find', 'ls'].includes(name)) {
          row.addChild(native.renderResult(result, options, theme, { ...ctx, lastComponent: undefined }));
        } else full(theme.fg(isError ? 'error' : 'toolOutput', visible(blocks.join('\n') || (isError ? 'Request failed' : 'Empty response'))));
        return row;
      }

      const { notices, log } = separateNotices(blocks, name, isError, partial, search);
      const page = name === 'read' && !isError && readPage(log, (ctx.args ?? {}) as Record<string, unknown>, details?.truncation?.outputLines);
      if (diff) {
        if (expanded) full(renderDiff(diffText(diff)));
        else row.addChild(editPreview(diff, theme, ctx));
      } else if (web && (partial || log || !notices.size)) preview(webPreview(name, log, theme, ctx, partial));
      else if (omitted && !isError) preview(theme.fg('warning', 'Image omitted · context limit'));
      else if (page) annotate(ctx, theme.fg('muted', count(page.lines, 'line') + ' · ' + page.more.toLocaleString() + ' more'));
      else if (task) preview(theme.fg(isError ? 'error' : 'warning', short(task)));
      else if (name === 'git_remote') {
        if (isError) full(theme.fg('error', visible(log)));
        else preview(theme.fg('toolOutput', short(log)));
      } else if (log || !notices.size) {
        if (images && !isError) annotate(ctx, theme.fg('muted', count(images, 'image')));
        else {
          const line = summary(name, log, theme, ctx);
          // A compiler can emit thousands of warnings. Sample those separately
          // from Pion decisions, which always stay visible in full.
          const warnings = name !== 'bash' ? null : log.match(/^(?:warning:|warn(?:ing)?\s*\[|npm warn\b)[^\n]*/gim);
          if (line && !warnings?.includes(line)) preview(theme.fg('toolOutput', line));
          if (warnings) {
            const distinct = new Set(warnings).size;
            const label = distinct > 1 ? count(distinct, 'warning') + ' · ' : '';
            preview(theme.fg('warning', label + short(warnings[0])));
          }
        }
      }
      for (const note of notices) full(theme.fg(isError ? 'error' : 'warning', visible(note)));
      if (details?.truncation?.truncated) {
        const reason = string(details.fullOutputPath) || string(details.fullOutputError);
        full(theme.fg('warning', 'Output truncated' + (reason ? ' · ' + visible(reason) : '')));
      }
      if (details?.imageUnsupportedByModel) {
        full(theme.fg('warning', visible(string(details.imageUnsupportedByModel)) + ' does not support images. It saw a placeholder instead.'));
      }
      return row;
    },
  };
}

export function compactTool<T extends { name: string }>(definition: T) {
  return { ...definition, ...toolRows(definition.name, definition as ToolRenderers) };
}
