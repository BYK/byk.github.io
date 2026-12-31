/**
 * Comments on a passage: a button that appears when a reader selects text, highlights on the
 * passages that have comments, and a card with those comments. The page's own HTML stays as it is.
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

export class Passages {
  private host = document.createElement("div");
  private root = this.host.attachShadow({ mode: "open" });
  private button = document.createElement("button");
  private card = document.createElement("div");
  private listening = new AbortController();
  private found = new Map<string, Range>();
  private selected: Quote | null = null;
  private enabled = false;

  /** The button and the card go next to `comments`, for its colours. `choose` gets the passage a reader wants to comment on, `show` what to put on a passage's card. */
  constructor(
    private article: Element,
    comments: Element,
    choose: (quote: Quote) => void,
    private show: (uris: string[]) => Node,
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
      if (quote) choose(quote);
    });
    this.card.className = "card";
    this.card.popover = "auto";
    this.card.role = "dialog";
    this.card.ariaLabel = "Comments on this passage";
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
        const over = this.found.size > 0 && this.under(clientX, clientY).length > 0;
        (article as HTMLElement).style.cursor = over ? "pointer" : "";
      },
      { signal },
    );
  }

  /** Look the passages up again, and highlight them. */
  update(quotes: Map<string, Quote>, enabled: boolean) {
    this.enabled = enabled;
    this.close();
    this.found.clear();
    if (quotes.size) {
      const index = new TextIndex(this.article);
      for (const [uri, quote] of quotes) {
        const range = index.find(quote);
        if (range) this.found.set(uri, range);
      }
    }
    if (!("highlights" in CSS)) return;
    if (this.found.size) CSS.highlights.set(HIGHLIGHT, new Highlight(...this.found.values()));
    else CSS.highlights.delete(HIGHLIGHT);
  }

  has(uri: string) {
    return this.found.has(uri);
  }

  scrollTo(uri: string) {
    const range = this.found.get(uri);
    if (!range) return;
    range.startContainer.parentElement!.scrollIntoView({ block: "center" });
    this.open(range, [uri]);
  }

  close() {
    if (this.card.matches(":popover-open")) this.card.hidePopover();
  }

  remove() {
    this.listening.abort();
    this.host.remove();
    if ("highlights" in CSS) CSS.highlights.delete(HIGHLIGHT);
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

  private under(x: number, y: number) {
    return [...this.found]
      .filter(([, range]) =>
        [...range.getClientRects()].some((r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom),
      )
      .map(([uri]) => uri);
  }

  private click(event: MouseEvent) {
    if ((event.target as Element).closest("a, button") || !getSelection()?.isCollapsed) return;
    const uris = this.under(event.clientX, event.clientY);
    if (uris.length) this.open(this.found.get(uris[0])!, uris);
  }

  private open(range: Range, uris: string[]) {
    this.card.replaceChildren(this.show(uris));
    this.card.showPopover();
    const box = range.getBoundingClientRect();
    this.place(this.card, box.left, box.bottom + 8);
  }
}

// Highlights are drawn by the page, so their colour has to be set there.
const sheet = new CSSStyleSheet();
sheet.replaceSync(
  `::highlight(${HIGHLIGHT}) { background-color: var(--comments-highlight, rgb(250 200 60 / 0.35)); }`,
);
document.adoptedStyleSheets.push(sheet);
