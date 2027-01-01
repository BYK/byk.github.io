/**
 * Comments on a passage: a button that appears when a reader selects text, highlights on the
 * passages that have comments, and a card next to the passage to read and write them. The page's own HTML stays as it is.
 */
import css from "./style";

export interface Quote {
  exact: string;
  prefix: string;
  suffix: string;
}

const MAX_QUOTE = 1500;
const CONTEXT = 32;
const HIGHLIGHT = "site-comments";
/** The passage that the card is about. */
const ACTIVE = "site-comments-active";
const SKIP = "script, style, button, svg, noscript";

/** The characters of the text that aren't spaces. Pages and apps disagree about the spaces. */
class TextIndex {
  text = "";
  private at: { node: Text; offset: number }[] = [];
  /** The same with the spaces a reader sees, and for each character above its place in here. */
  private readable = "";
  private places: number[] = [];

  constructor(root: Element) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let block: Element | null = null;
    for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
      if (node.parentElement!.closest(SKIP)) continue;
      const own = blockOf(node.parentElement!, root);
      if (own !== block) this.space();
      block = own;
      for (let offset = 0; offset < node.data.length; offset++) {
        const char = node.data[offset];
        if (/\s/.test(char)) {
          this.space();
          continue;
        }
        this.places.push(this.readable.length);
        this.readable += char;
        this.text += char;
        this.at.push({ node, offset });
      }
    }
  }

  private space() {
    if (this.readable && !this.readable.endsWith(" ")) this.readable += " ";
  }

  quote(range: Range): Quote | null {
    const inside = ({ node, offset }: { node: Text; offset: number }) =>
      range.comparePoint(node, offset) === 0 && range.comparePoint(node, offset + 1) === 0;
    const first = this.at.findIndex(inside);
    if (first < 0) return null;
    let last = first;
    while (last + 1 < this.at.length && inside(this.at[last + 1])) last++;
    const start = this.places[first];
    const end = this.places[last] + 1;
    if (end - start > MAX_QUOTE) return null;
    return {
      exact: this.readable.slice(start, end),
      prefix: this.readable.slice(Math.max(0, start - CONTEXT), start),
      suffix: this.readable.slice(end, end + CONTEXT),
    };
  }

  /** Where the passage is now, or null if it was rewritten. The words around it settle ties. */
  find(quote: Quote): Range | null {
    const [exact, prefix, suffix] = [quote.exact, quote.prefix, quote.suffix].map((s) => s.replace(/\s+/g, ""));
    if (!exact) return null;
    let best = -1;
    let bestScore = -1;
    for (let i = this.text.indexOf(exact); i >= 0; i = this.text.indexOf(exact, i + 1)) {
      let score = 0;
      for (let n = 1; n <= prefix.length && this.text[i - n] === prefix[prefix.length - n]; n++) score++;
      for (let n = 0; n < suffix.length && this.text[i + exact.length + n] === suffix[n]; n++) score++;
      if (score > bestScore) [best, bestScore] = [i, score];
    }
    if (best < 0) return null;
    const range = document.createRange();
    const [from, to] = [this.at[best], this.at[best + exact.length - 1]];
    range.setStart(from.node, from.offset);
    range.setEnd(to.node, to.offset + 1);
    return range;
  }
}

function blockOf(element: Element, root: Element) {
  let own = element;
  while (own !== root && getComputedStyle(own).display.startsWith("inline")) own = own.parentElement!;
  return own;
}

/** Draw something again without interrupting someone who is typing in it. */
export function redraw(root: ShadowRoot, draw: () => void) {
  const typing = root.activeElement;
  draw();
  if (!(typing instanceof HTMLTextAreaElement || typing instanceof HTMLInputElement)) return;
  const same = root.querySelector<HTMLTextAreaElement | HTMLInputElement>(
    typing.name ? `[name="${typing.name}"]` : typing.localName,
  );
  if (!same || same === typing) return;
  same.focus({ preventScroll: true });
  // Email fields have no selection.
  if (typing.selectionStart !== null) same.setSelectionRange(typing.selectionStart, typing.selectionEnd);
}

interface Options {
  /** A reader wants to see the comments on a passage, or to write one. */
  choose(quote: Quote, write: boolean): void;
  /** What goes on the card. */
  show(): Node[];
  /** The card was closed. */
  closed(): void;
}

const GAP = 24;
const WIDEST = 384;
const NARROWEST = 264;

export class Passages {
  private host = document.createElement("div");
  readonly root = this.host.attachShadow({ mode: "open" });
  private button = document.createElement("button");
  private card = document.createElement("div");
  private listening = new AbortController();
  private found = new Map<string, { range: Range; quote: Quote }>();
  private selected: Quote | null = null;
  private current: Range | null = null;
  private enabled = false;

  /** The button and the card go next to `comments`, for its colours. */
  constructor(
    private article: Element,
    comments: Element,
    private options: Options,
  ) {
    const style = document.createElement("style");
    style.textContent = css;
    this.button.className = "select";
    this.button.type = "button";
    this.button.textContent = "Comment on this";
    this.button.hidden = true;
    // Pressing the button must not clear the selection first.
    this.button.addEventListener("pointerdown", (event) => event.preventDefault());
    this.button.addEventListener("click", () => {
      const quote = this.selected;
      this.button.hidden = true;
      getSelection()?.removeAllRanges();
      if (quote) options.choose(quote, true);
    });
    this.card.className = "card";
    this.card.popover = "auto";
    this.card.role = "dialog";
    this.card.ariaLabel = "Comments on this passage";
    this.card.addEventListener("toggle", () => {
      if (!this.isOpen) this.leave();
    });
    this.root.append(style, this.button, this.card);
    comments.before(this.host);

    const { signal } = this.listening;
    let timer = 0;
    document.addEventListener(
      "selectionchange",
      () => {
        clearTimeout(timer);
        timer = window.setTimeout(() => this.offer(), 150);
      },
      { signal },
    );
    article.addEventListener("click", (event) => this.click(event as MouseEvent), { signal });
    article.addEventListener(
      "pointermove",
      (event) => {
        const { clientX, clientY } = event as PointerEvent;
        (article as HTMLElement).style.cursor = this.under(clientX, clientY) ? "pointer" : "";
      },
      { signal },
    );
    window.addEventListener("resize", () => this.arrange(), { signal });
    // A phone's keyboard covers the bottom of the page, and with it the card.
    const fit = () => {
      const { height, offsetTop } = visualViewport!;
      this.card.style.setProperty("--visible", `${height}px`);
      this.card.style.setProperty("--covered", `${Math.max(0, innerHeight - height - offsetTop)}px`);
    };
    for (const type of ["resize", "scroll"]) visualViewport?.addEventListener(type, fit, { signal });
  }

  /** Look the passages up again, and highlight them. */
  update(quotes: Map<string, Quote>, enabled: boolean) {
    this.enabled = enabled;
    this.found.clear();
    if (quotes.size) {
      const index = new TextIndex(this.article);
      for (const [uri, quote] of quotes) {
        const range = index.find(quote);
        if (range) this.found.set(uri, { range, quote });
      }
    }
    mark(HIGHLIGHT, [...this.found.values()].map(({ range }) => range));
  }

  has(uri: string) {
    return this.found.has(uri);
  }

  get isOpen() {
    return this.card.matches(":popover-open");
  }

  /** The comments on any part of the passage that the card is about. */
  get here(): string[] {
    const { current } = this;
    if (!current) return [];
    return [...this.found].filter(([, { range }]) => overlap(range, current)).map(([uri]) => uri);
  }

  /** Put the card next to a passage. False if the passage isn't there any more. */
  open(quote: Quote): boolean {
    const range = new TextIndex(this.article).find(quote);
    if (!range) return false;
    this.current = range;
    mark(ACTIVE, [range]);
    this.card.scrollTop = 0;
    this.draw();
    if (!this.isOpen) this.card.showPopover();
    this.arrange();
    this.reveal();
    return true;
  }

  draw() {
    if (this.current) redraw(this.root, () => this.card.replaceChildren(...this.options.show()));
  }

  close() {
    if (this.isOpen) this.card.hidePopover();
    this.leave();
  }

  private leave() {
    if (!this.current) return;
    this.current = null;
    mark(ACTIVE, []);
    this.options.closed();
  }

  remove() {
    this.listening.abort();
    this.host.remove();
    mark(HIGHLIGHT, []);
    mark(ACTIVE, []);
  }

  private offer() {
    const selection = getSelection();
    const usable =
      this.enabled && selection?.rangeCount && !selection.isCollapsed && this.article.contains(selection.anchorNode);
    const range = usable ? selection.getRangeAt(0) : null;
    this.selected = range && new TextIndex(this.article).quote(range);
    this.button.hidden = !this.selected;
    if (!range || !this.selected) return;
    // Below the selection, since phones put their own menu above it.
    const box = range.getBoundingClientRect();
    this.place(this.button, box.left + box.width / 2 - this.button.offsetWidth / 2, Math.min(box.bottom + 12, innerHeight - 64));
  }

  /** Put something at a place in the window, and let it scroll along with the page from there. */
  private place(element: HTMLElement, x: number, y: number) {
    const most = document.documentElement.clientWidth - element.offsetWidth - 8;
    element.style.left = element.style.top = "0";
    const origin = element.getBoundingClientRect();
    element.style.left = `${Math.max(8, Math.min(x, most)) - origin.left}px`;
    element.style.top = `${y - origin.top}px`;
  }

  /** Beside the text if there is room, at the bottom of a phone's screen, or else under the passage. */
  private arrange() {
    const { card, current } = this;
    if (!current || !this.isOpen) return;
    const text = this.article.getBoundingClientRect();
    const box = current.getBoundingClientRect();
    const room = document.documentElement.clientWidth - text.right - GAP - 12;
    const sheet = matchMedia("(max-width: 40rem)").matches;
    const beside = !sheet && room >= NARROWEST;
    card.classList.toggle("sheet", sheet);
    card.classList.toggle("beside", beside);
    card.style.left = card.style.top = card.style.width = "";
    if (beside) {
      card.style.width = `${Math.min(WIDEST, room)}px`;
      this.place(card, text.right + GAP, box.top);
    } else if (!sheet) this.place(card, box.left, box.bottom + 8);
  }

  /** Scroll as little as needed to see the start of the passage and the card. */
  private reveal() {
    const text = this.current!.getBoundingClientRect();
    const card = this.card.getBoundingClientRect();
    const margin = 96;
    const isSheet = this.card.classList.contains("sheet");
    const over = isSheet ? text.bottom + GAP - card.top : Math.max(text.bottom, card.bottom) + GAP - innerHeight;
    const by = text.top < margin ? text.top - margin : Math.min(Math.max(0, over), text.top - margin);
    if (by) scrollBy({ top: by, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
  }

  private under(x: number, y: number): Quote | null {
    for (const { range, quote } of this.found.values()) {
      const hit = [...range.getClientRects()].some((r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom);
      if (hit) return quote;
    }
    return null;
  }

  private click(event: MouseEvent) {
    if ((event.target as Element).closest("a, button") || !getSelection()?.isCollapsed) return;
    const quote = this.under(event.clientX, event.clientY);
    if (quote) this.options.choose(quote, false);
  }
}

const overlap = (a: Range, b: Range) =>
  a.compareBoundaryPoints(Range.END_TO_START, b) < 0 && a.compareBoundaryPoints(Range.START_TO_END, b) > 0;

function mark(name: string, ranges: Range[]) {
  if (!("highlights" in CSS)) return;
  if (!ranges.length) return void CSS.highlights.delete(name);
  const highlight = new Highlight(...ranges);
  highlight.priority = name === ACTIVE ? 1 : 0;
  CSS.highlights.set(name, highlight);
}

// Highlights are drawn by the page, so their colour has to be set there.
const sheet = new CSSStyleSheet();
sheet.replaceSync(
  `::highlight(${HIGHLIGHT}) { background-color: var(--comments-highlight, rgb(250 200 60 / 0.35)); }
  ::highlight(${ACTIVE}) { background-color: var(--comments-highlight-active, rgb(250 200 60 / 0.45)); }`,
);
document.adoptedStyleSheets.push(sheet);
