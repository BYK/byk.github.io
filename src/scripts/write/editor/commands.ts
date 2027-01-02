/** From Stormbox, MPL 2.0. See syntax.ts. */
import { EditorSelection, type ChangeSpec, type EditorState } from '@codemirror/state';
import type { Command, EditorView, KeyBinding } from '@codemirror/view';

import { lineClasses } from './live-preview';
import { LIST_MARKER, QUOTE_MARKER } from './preview-items';

interface BlockPrefix {
  quote: string;
  indent: string;
  marker: string;
  task: string;
  /** Length of everything before the line's own text. */
  length: number;
}

/**
 * A lone marker indented under a list item. CommonMark reads it as text of the
 * item above until something follows the marker.
 */
function isEmptyNestedItem(state: EditorState, from: number, indent: number): boolean {
  const line = state.doc.lineAt(from);
  if (!indent || line.number === 1 || !/^[ \t>]*(?:[-*+]|\d+[.)])[ \t]*$/u.test(line.text)) return false;
  const above = blockPrefix(state, state.doc.line(line.number - 1).from);
  return !!above?.marker && indent >= above.indent.length + above.marker.length;
}

/** The quote and list syntax that opens the line at `from`, as the parser reads it. */
function blockPrefix(state: EditorState, from: number): BlockPrefix | null {
  const classes = lineClasses(state, from);
  if (/\bmd-code-block\b/u.test(classes)) return null;
  const { text } = state.doc.lineAt(from);
  const quote = /\bmd-quote\b/u.test(classes) ? QUOTE_MARKER.exec(text)?.[0] ?? '' : '';
  const indent = /^[ \t]*/u.exec(text.slice(quote.length))![0];
  const start = quote.length + indent.length;
  const marker = /\bmd-list\b/u.test(classes) || isEmptyNestedItem(state, from, indent.length)
    ? LIST_MARKER.exec(text.slice(start))?.[0] ?? ''
    : '';
  const task = marker ? /^\[[ xX]\](?:[ \t]+|$)/u.exec(text.slice(start + marker.length))?.[0] ?? '' : '';
  if (!quote && !marker) return null;
  return {
    quote,
    indent: marker ? indent : '',
    marker,
    task,
    length: marker ? start + marker.length + task.length : quote.length,
  };
}

function nextMarker(marker: string): string {
  const ordered = /^(\d+)([.)])/u.exec(marker);
  return ordered ? `${Number(ordered[1]) + 1}${ordered[2]} ` : `${marker[0]} `;
}

/** Moves list items one level in or out and numbers them for the list they join. */
function shiftListItem(view: EditorView, direction: 1 | -1): boolean {
  const { state } = view;
  const { from, to } = state.selection.main;
  const changes: ChangeSpec[] = [];
  const moved = new Map<number, BlockPrefix>();
  const itemAt = (number: number) =>
    moved.get(number) ?? blockPrefix(state, state.doc.line(number).from);
  /** The nearest item above line `number` that is indented by at most `indent`. */
  const itemAbove = (number: number, indent: number) => {
    for (let at = number - 1; at > 0; at -= 1) {
      const line = state.doc.line(at);
      const item = itemAt(at);
      if (item?.marker && item.indent.length <= indent) return item;
      const isInList = !/^\S/u.test(line.text) || /\bmd-(?:lazy|list)\b/u.test(lineClasses(state, line.from));
      if (!isInList) return null;
    }
    return null;
  };
  let inList = false;
  for (let at = from; at <= to;) {
    const line = state.doc.lineAt(at);
    at = line.to + 1;
    const item = blockPrefix(state, line.from);
    if (!item?.marker) continue;
    const width = item.indent.length;
    let indent: number;
    if (direction > 0) {
      const parent = itemAbove(line.number, width);
      if (!parent) continue;
      indent = parent.indent.length + parent.marker.length;
      if (indent <= width) continue;
    } else {
      if (width === 0) continue;
      indent = itemAbove(line.number, width - 1)?.indent.length ?? 0;
    }
    inList = true;
    const sibling = itemAbove(line.number, indent);
    const ordered = /^\d+([.)])/u.exec(item.marker);
    let { marker } = item;
    if (ordered) {
      marker = sibling?.indent.length === indent && /^\d/u.test(sibling.marker)
        ? nextMarker(sibling.marker)
        : `1${ordered[1]} `;
    }
    moved.set(line.number, { ...item, indent: ' '.repeat(indent), marker });
    const start = line.from + item.quote.length;
    changes.push(
      { from: start, to: start + width, insert: ' '.repeat(indent) },
      { from: start + width, to: start + width + item.marker.length, insert: marker },
    );
  }
  if (!inList) return false;
  const update = state.changes(changes);
  view.dispatch({
    changes: update,
    selection: state.selection.map(update, 1),
    userEvent: direction > 0 ? 'input.indent' : 'delete.dedent',
  });
  return true;
}

/**
 * Enter in a list or quote starts the next item. On an empty item it moves
 * out one level, and from the outermost level it leaves the block.
 */
export const continueBlock: Command = (view) => {
  const { state } = view;
  const { main } = state.selection;
  if (state.selection.ranges.length > 1 || !main.empty) return false;
  const line = state.doc.lineAt(main.head);
  const prefix = blockPrefix(state, line.from);
  if (!prefix || main.head < line.from + prefix.length) return false;
  if (line.text.slice(prefix.length).trim() === '') {
    if (prefix.indent && shiftListItem(view, -1)) return true;
    // A blank line ends the block; without it the next text would join it.
    const outer = prefix.marker ? prefix.quote : '';
    const insert = `${outer.trimEnd()}${state.lineBreak}${outer}`;
    view.dispatch({
      changes: { from: line.from, to: line.to, insert },
      selection: { anchor: line.from + insert.length },
      scrollIntoView: true,
      userEvent: 'input',
    });
    return true;
  }
  const insert = state.lineBreak + prefix.quote + prefix.indent
    + (prefix.marker ? nextMarker(prefix.marker) : '')
    + (prefix.task ? '[ ] ' : '');
  view.dispatch({
    changes: { from: main.head, insert },
    selection: { anchor: main.head + insert.length },
    scrollIntoView: true,
    userEvent: 'input',
  });
  return true;
};

/** Backspace right after a list or quote marker removes the marker. */
export const deleteBlockMarker: Command = (view) => {
  const { state } = view;
  const { main } = state.selection;
  if (!main.empty) return false;
  const line = state.doc.lineAt(main.head);
  const prefix = blockPrefix(state, line.from);
  if (!prefix || main.head !== line.from + prefix.length) return false;
  const from = line.from + (prefix.marker ? prefix.quote.length + prefix.indent.length : 0);
  view.dispatch({ changes: { from, to: main.head }, userEvent: 'delete.backward' });
  return true;
};

/** Tab nests a list item under the one above; anywhere else it moves focus. */
export const nestListItem: Command = (view) => shiftListItem(view, 1);
export const liftListItem: Command = (view) => shiftListItem(view, -1);

/** Wraps each selected line's text in `marker`, or unwraps text that already has it. */
export function toggleSpan(marker: string): Command {
  const size = marker.length;
  return (view) => {
    const { state } = view;
    view.dispatch(state.changeByRange((range) => {
      const { doc } = state;
      const at = (from: number, to: number) => doc.sliceString(Math.max(0, from), to);
      if (range.empty) {
        const { head } = range;
        const closes = at(head, head + size) === marker;
        if (closes && at(head - size, head) === marker) {
          return {
            changes: { from: head - size, to: head + size },
            range: EditorSelection.cursor(head - size),
          };
        }
        if (closes) return { range: EditorSelection.cursor(head + size) };
        return {
          changes: { from: head, insert: marker + marker },
          range: EditorSelection.cursor(head + size),
        };
      }
      const { from, to } = range;
      const isWrapped = at(from - size, from) === marker && at(to, to + size) === marker
        // `*` beside another `*` belongs to a strong marker.
        && (size > 1 || (at(from - 2, from - 1) !== marker || at(from - 3, from - 2) === marker));
      if (isWrapped) {
        return {
          changes: [{ from: from - size, to: from }, { from: to, to: to + size }],
          range: EditorSelection.range(from - size, to - size),
        };
      }
      const changes: Array<{ from: number; insert: string }> = [];
      for (let start = from; start <= to;) {
        const line = doc.lineAt(start);
        const prefix = blockPrefix(state, line.from)?.length ?? 0;
        const textFrom = Math.max(start, line.from + prefix);
        const text = doc.sliceString(textFrom, Math.max(textFrom, Math.min(to, line.to)));
        const trimmed = text.trim();
        if (trimmed) {
          const lead = textFrom + text.indexOf(trimmed);
          changes.push({ from: lead, insert: marker }, { from: lead + trimmed.length, insert: marker });
        }
        start = line.to + 1;
      }
      if (changes.length === 0) return { range };
      return {
        changes,
        range: EditorSelection.range(
          changes[0].from + size,
          changes.at(-1)!.from + size * (changes.length - 1),
        ),
      };
    }), { scrollIntoView: true, userEvent: 'input' });
    return true;
  };
}

export const LONE_URL = /^(?:https?:\/\/|mailto:)\S+$/iu;

/** A link destination that Markdown reads back as exactly `url`. */
export function linkDestination(url: string): string {
  return /[()<>\\]/u.test(url)
    ? url.replace(/[()<>\\]/gu, (char) => encodeURIComponent(char).replace('(', '%28').replace(')', '%29'))
    : url;
}

/** Turns the selection into a link and leaves the caret where the missing part goes. */
export const insertLink: Command = (view) => {
  const { state } = view;
  const { from, to } = state.selection.main;
  const selected = state.sliceDoc(from, to);
  const isUrl = LONE_URL.test(selected.trim());
  const insert = isUrl ? `[](${linkDestination(selected.trim())})` : `[${selected}]()`;
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: from + (isUrl || !selected ? 1 : insert.length - 1) },
    scrollIntoView: true,
    userEvent: 'input',
  });
  return true;
};

/** Makes the current line a heading, then a smaller one, then text again. */
export const cycleHeading: Command = (view) => {
  const line = view.state.doc.lineAt(view.state.selection.main.head);
  const marker = /^#{1,6}[ \t]+/u.exec(line.text)?.[0] ?? '';
  const next = { '': '## ', '## ': '### ' }[marker] ?? '';
  const changes = view.state.changes({ from: line.from, to: line.from + marker.length, insert: next });
  view.dispatch({ changes, selection: view.state.selection.map(changes, 1), userEvent: 'input' });
  return true;
};

/** Starts each selected line with `marker`, or takes it away if they all have it. */
export function toggleLines(marker: '- ' | '1. ' | '> '): Command {
  const existing = marker === '> ' ? /^> ?/u : /^[ \t]*(?:[*+-]|\d{1,9}[.)])[ \t]+/u;
  const same = marker === '1. ' ? /^[ \t]*\d/u : marker === '- ' ? /^[ \t]*[*+-][ \t]/u : /^>/u;
  return (view) => {
    const { state } = view;
    const { from, to } = state.selection.main;
    const lines = [];
    for (let at = from; at <= to; at = lines.at(-1)!.to + 1) lines.push(state.doc.lineAt(at));
    const filled = lines.length > 1 ? lines.filter((line) => line.text.trim()) : lines;
    const remove = filled.every((line) => same.test(line.text));
    const changes = state.changes(filled.map((line, index) => ({
      from: line.from,
      to: line.from + (existing.exec(line.text)?.[0].length ?? 0),
      insert: remove ? '' : marker === '1. ' ? `${index + 1}. ` : marker,
    })));
    view.dispatch({
      changes,
      selection: state.selection.map(changes, 1),
      scrollIntoView: true,
      userEvent: 'input',
    });
    return true;
  };
}

/** Code inside a line, or a block of it when whole lines are selected or the line is empty. */
export const toggleCode: Command = (view) => {
  const { state } = view;
  const { from, to } = state.selection.main;
  const first = state.doc.lineAt(from);
  const last = state.doc.lineAt(to);
  if (first.text.trim() && first.number === last.number) return toggleSpan('`')(view);
  view.dispatch({
    changes: [{ from: first.from, insert: '```\n' }, { from: last.to, insert: '\n```' }],
    selection: { anchor: from + 4, head: to + 4 },
    scrollIntoView: true,
    userEvent: 'input',
  });
  return true;
};

/** Adds the next numbered footnote at the caret, and moves to its text at the end. */
export const insertFootnote: Command = (view) => {
  const source = view.state.doc.toString();
  const used = [...source.matchAll(/\[\^(\d+)\]/gu)].map((match) => Number(match[1]));
  const mark = `[^${Math.max(0, ...used) + 1}]`;
  const at = view.state.selection.main.to;
  // At the very end, the text below has to start after the mark itself.
  const before = source.slice(0, at) + mark + source.slice(at);
  const body = before.trimEnd();
  const gap = /^\[\^[^\]]+\]:.*$/u.test(body.slice(body.lastIndexOf('\n') + 1)) ? '\n' : '\n\n';
  const end = Math.max(at, source.trimEnd().length);
  view.dispatch({
    changes: [{ from: at, insert: mark }, { from: end, to: source.length, insert: `${gap}${mark}: ` }],
    selection: { anchor: end + mark.length + gap.length + mark.length + 2 },
    scrollIntoView: true,
    userEvent: 'input',
  });
  return true;
};

export const markdownKeymap: readonly KeyBinding[] = [
  { key: 'Enter', run: continueBlock },
  { key: 'Backspace', run: deleteBlockMarker },
  { key: 'Tab', run: nestListItem, shift: liftListItem },
  { key: 'Mod-b', run: toggleSpan('**'), preventDefault: true },
  { key: 'Mod-i', run: toggleSpan('_'), preventDefault: true },
  { key: 'Mod-Shift-x', run: toggleSpan('~~'), preventDefault: true },
  { key: 'Mod-e', run: toggleSpan('`'), preventDefault: true },
  { key: 'Mod-k', run: insertLink, preventDefault: true },
];
