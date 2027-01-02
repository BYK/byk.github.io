/** From Stormbox, MPL 2.0. See syntax.ts. */
import { Facet, StateEffect, StateField, type EditorState, type Extension, type Range } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";

import { previewItems, type MarkerGlyph, type PreviewItem } from "./preview-items";

class GlyphWidget extends WidgetType {
  constructor(private readonly glyph: MarkerGlyph) {
    super();
  }

  override eq(other: GlyphWidget) {
    return JSON.stringify(other.glyph) === JSON.stringify(this.glyph);
  }

  override toDOM() {
    const { glyph } = this;
    const element = document.createElement("span");
    element.className = `md-glyph md-glyph-${glyph.type}`;
    if (glyph.type === "bullet") element.textContent = "•";
    if (glyph.type === "number") element.textContent = glyph.text;
    if (glyph.type === "task") element.textContent = glyph.checked ? "☑" : "☐";
    return element;
  }

  override ignoreEvent() {
    return false;
  }
}

class ImageWidget extends WidgetType {
  constructor(
    private readonly src: string,
    private readonly alt: string,
  ) {
    super();
  }

  override eq(other: ImageWidget) {
    return other.src === this.src && other.alt === this.alt;
  }

  override toDOM(view: EditorView) {
    const image = document.createElement("img");
    image.className = "md-picture";
    image.src = this.src;
    image.alt = this.alt;
    // The caret is placed by height, which is only known now.
    image.addEventListener("load", () => view.requestMeasure());
    return image;
  }

  override ignoreEvent() {
    return false;
  }
}

/** Where the picture at an address in the post can be seen now, or null if it can't. */
type FindImage = (url: string) => string | null;

const findImage = Facet.define<FindImage, FindImage>({ combine: (values) => values[0] });

interface Preview {
  items: readonly PreviewItem[];
  focused: boolean;
  decorations: DecorationSet;
}

const focusEffect = StateEffect.define<boolean>();

function decorate(state: EditorState, items: readonly PreviewItem[], focused: boolean): Preview {
  const find = state.facet(findImage);
  const ranges: Range<Decoration>[] = [];
  const active = (from: number, to: number) =>
    focused && state.selection.ranges.some((range) => range.from <= to && range.to >= from);
  for (const item of items) {
    if (item.type === "line") {
      ranges.push(Decoration.line({ class: item.className }).range(item.at));
    } else if (item.type === "style") {
      ranges.push(Decoration.mark({ class: item.className }).range(item.from, item.to));
    } else if (item.type === "marker") {
      ranges.push(
        (active(item.reveal.from, item.reveal.to)
          ? Decoration.mark({ class: "md-marker" })
          : Decoration.replace(item.glyph ? { widget: new GlyphWidget(item.glyph) } : {})
        ).range(item.from, item.to),
      );
    } else {
      const src = find(item.url);
      if (!src) continue;
      const widget = new ImageWidget(src, item.alt);
      ranges.push(
        active(item.from, item.to)
          ? Decoration.widget({ widget, side: 1 }).range(item.to)
          : Decoration.replace({ widget }).range(item.from, item.to),
      );
    }
  }
  return { items, focused, decorations: Decoration.set(ranges, true) };
}

const previewField = StateField.define<Preview>({
  create: (state) => decorate(state, previewItems(state.doc.toString()), false),
  update(preview, transaction) {
    let { focused, items } = preview;
    for (const effect of transaction.effects) if (effect.is(focusEffect)) focused = effect.value;
    if (transaction.docChanged) items = previewItems(transaction.newDoc.toString());
    else if (!transaction.selection && focused === preview.focused) return preview;
    return decorate(transaction.state, items, focused);
  },
  provide: (field) => EditorView.decorations.from(field, (preview) => preview.decorations),
});

/** Classes the parser gave the line that starts at `from`, for the editing commands. */
export const lineClasses = (state: EditorState, from: number): string =>
  state
    .field(previewField)
    .items.map((item) => (item.type === "line" && item.at === from ? item.className : ""))
    .join(" ");

/**
 * Draws Markdown formatted in place. Syntax shows only where the selection touches it; the document
 * itself stays plain Markdown.
 */
export const livePreview = (find: FindImage): Extension => [
  findImage.of(find),
  previewField,
  EditorView.focusChangeEffect.of((_state, focusing) => focusEffect.of(focusing)),
];
