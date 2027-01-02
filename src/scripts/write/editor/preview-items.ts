/** From Stormbox, MPL 2.0. See syntax.ts. */
import type { List, ListItem, Nodes, Parent } from 'mdast';

import { nodeRange, parseMarkdown } from './syntax';

export type MarkerGlyph =
  | { type: 'bullet' }
  | { type: 'number'; text: string }
  | { type: 'rule' }
  | { type: 'task'; checked: boolean };

/** What the live preview draws over the Markdown source. */
export type PreviewItem =
  | { type: 'image'; from: number; to: number; url: string; alt: string }
  | { type: 'line'; at: number; className: string }
  | {
      /** Syntax that is hidden, or drawn as `glyph`, until the selection touches `reveal`. */
      type: 'marker';
      from: number;
      to: number;
      reveal: { from: number; to: number };
      glyph?: MarkerGlyph;
    }
  | { type: 'style'; from: number; to: number; className: string };

export const LIST_MARKER = /^([*+-]|\d{1,9}[.)])(?:[ \t]+|$)/u;
export const QUOTE_MARKER = /^[ \t]*(?:>[ \t]?)+/u;
const TASK_MARKER = /^(?:[*+-]|\d{1,9}[.)])[ \t]+(\[[ xX]\])/u;
const ESCAPE = /\\[!-/:-@[-`{-~]/gu;

const SPAN_CLASSES: Partial<Record<Nodes['type'], string>> = {
  delete: 'md-delete',
  emphasis: 'md-emphasis',
  strong: 'md-strong',
};

class Preview {
  readonly items: PreviewItem[] = [];

  constructor(private readonly source: string) {
    this.visitChildren(parseMarkdown(source));
  }

  private visitChildren(node: Parent): void {
    for (const child of node.children) this.visit(child as Nodes, node);
  }

  private visit(node: Nodes, parent: Parent): void {
    const { from, to } = nodeRange(node);
    switch (node.type) {
      case 'blockquote':
        if (parent.type !== 'blockquote') this.quote(from, to);
        break;
      case 'code':
        this.codeBlock(from, to);
        return;
      case 'delete':
      case 'emphasis':
      case 'strong':
        this.span(node, SPAN_CLASSES[node.type]!);
        break;
      case 'heading':
        this.heading(from, node.depth);
        break;
      case 'image':
        this.style(from, to, 'md-image');
        this.items.push({ type: 'image', from, to, url: node.url, alt: node.alt ?? '' });
        return;
      case 'definition':
        this.lines(from, to, 'md-definition');
        return;
      case 'footnoteDefinition':
        this.lines(from, to, 'md-footnote');
        break;
      case 'footnoteReference':
        this.style(from, to, 'md-footnote-mark');
        return;
      case 'html':
      case 'imageReference':
        this.style(from, to, 'md-html');
        return;
      case 'inlineCode':
        this.inlineCode(from, to);
        return;
      case 'link':
      case 'linkReference':
        this.link(node, from, to);
        break;
      case 'list':
        this.list(node);
        break;
      case 'table':
        this.lines(from, to, 'md-table');
        break;
      case 'text':
        for (const match of this.source.slice(from, to).matchAll(ESCAPE)) {
          const at = from + match.index;
          this.marker(at, at + 1, { from: at, to: at + 2 });
        }
        return;
      case 'thematicBreak':
        this.marker(from, to, this.lineAt(from), { type: 'rule' });
        return;
      default:
    }
    if ('children' in node) this.visitChildren(node);
  }

  private span(node: Parent & Nodes, className: string): void {
    const { from, to } = nodeRange(node);
    const first = node.children[0];
    const last = node.children.at(-1);
    if (!first || !last) return;
    this.marker(from, nodeRange(first as Nodes).from, { from, to });
    this.style(from, to, className);
    this.marker(nodeRange(last as Nodes).to, to, { from, to });
  }

  private link(node: Parent & Nodes, from: number, to: number): void {
    if (this.source[from] === '[') {
      this.span(node, 'md-link');
      return;
    }
    if (this.source[from] === '<') {
      this.marker(from, from + 1, { from, to });
      this.marker(to - 1, to, { from, to });
    }
    this.style(from, to, 'md-link');
  }

  private inlineCode(from: number, to: number): void {
    let fence = 0;
    while (this.source[from + fence] === '`') fence += 1;
    this.marker(from, from + fence, { from, to });
    this.style(from, to, 'md-code');
    this.marker(to - fence, to, { from, to });
  }

  private heading(from: number, depth: number): void {
    const line = this.lineAt(from);
    this.line(line.from, `md-heading md-heading-${depth}`);
    const marker = /^#{1,6}[ \t]*/u.exec(this.source.slice(from, line.to));
    if (marker) this.marker(from, from + marker[0].length, line);
  }

  private quote(from: number, to: number): void {
    let at = from;
    while (at <= to) {
      const line = this.lineAt(at);
      const marker = QUOTE_MARKER.exec(this.source.slice(at, line.to));
      const depth = marker ? marker[0].split('>').length - 1 : 1;
      this.line(line.from, `md-quote md-quote-${Math.min(depth, 3)}`);
      if (marker) {
        const end = at + marker[0].length;
        this.marker(at, end, { from: at, to: end });
      }
      at = line.to + 1;
    }
  }

  private codeBlock(from: number, to: number): void {
    const first = this.lineAt(from);
    const fence = /^(?:`{3,}|~{3,})/u.exec(this.source.slice(from, to))?.[0];
    let at = first.from;
    while (at <= to) {
      const line = this.lineAt(at);
      const text = this.source.slice(line.from, line.to).replace(QUOTE_MARKER, '').trim();
      const isFence = !!fence && (at === first.from
        || (line.to >= to && text.length >= fence.length && text === fence[0].repeat(text.length)));
      this.line(line.from, isFence ? 'md-code-block md-fence' : 'md-code-block');
      at = line.to + 1;
    }
  }

  private list(list: List): void {
    list.children.forEach((item: ListItem, index) => {
      const { from, to } = nodeRange(item);
      const line = this.lineAt(from);
      this.lazyLines(line.to + 1, to);
      const text = this.source.slice(from, line.to);
      const marker = LIST_MARKER.exec(text);
      if (!marker) return;
      const end = from + marker[0].length;
      const reveal = { from, to: end };
      this.line(line.from, 'md-list');
      this.style(from - /[ \t]*$/u.exec(this.source.slice(line.from, from))![0].length, from, 'md-indent');
      const task = TASK_MARKER.exec(text);
      if (task && typeof item.checked === 'boolean') {
        const taskEnd = from + task[0].length;
        this.marker(from, taskEnd, { from, to: taskEnd }, { type: 'task', checked: item.checked });
      } else if (list.ordered) {
        const number = `${(list.start ?? 1) + index}${marker[1].slice(-1)}`;
        if (number === marker[1]) this.style(from, end, 'md-list-marker');
        else this.marker(from, end, reveal, { type: 'number', text: number });
      } else {
        this.marker(from, end, reveal, { type: 'bullet' });
      }
    });
  }

  /** Unindented text that Markdown still reads as part of the list item above. */
  private lazyLines(from: number, to: number): void {
    for (let at = from; at <= to;) {
      const line = this.lineAt(at);
      const text = this.source.slice(line.from, line.to);
      if (/^\S/u.test(text) && !LIST_MARKER.test(text)) this.line(line.from, 'md-lazy');
      at = line.to + 1;
    }
  }

  private lineAt(offset: number): { from: number; to: number } {
    const end = this.source.indexOf('\n', offset);
    return {
      from: offset === 0 ? 0 : this.source.lastIndexOf('\n', offset - 1) + 1,
      to: end < 0 ? this.source.length : end,
    };
  }

  private lines(from: number, to: number, className: string): void {
    for (let at = from; at <= to; at = this.lineAt(at).to + 1) this.line(this.lineAt(at).from, className);
  }

  private line(at: number, className: string): void {
    this.items.push({ type: 'line', at: at, className });
  }

  private style(from: number, to: number, className: string): void {
    if (to > from) {
      this.items.push({ type: 'style', from: from, to: to, className });
    }
  }

  private marker(
    from: number,
    to: number,
    reveal: { from: number; to: number },
    glyph?: MarkerGlyph,
  ): void {
    if (to <= from) return;
    this.items.push({
      type: 'marker',
      from: from,
      to: to,
      reveal: reveal,
      ...(glyph ? { glyph } : {}),
    });
  }
}

export const previewItems = (source: string): PreviewItem[] => new Preview(source).items;
