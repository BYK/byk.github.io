/** The Markdown editor, made from Stormbox's. MPL 2.0, see syntax.ts. */
import { history, historyKeymap, redo, standardKeymap, undo } from "@codemirror/commands";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap, placeholder, type Command } from "@codemirror/view";

import {
  LONE_URL,
  cycleHeading,
  insertFootnote,
  insertLink,
  linkDestination,
  markdownKeymap,
  toggleCode,
  toggleLines,
  toggleSpan,
} from "./commands";
import { livePreview } from "./live-preview";

const COMMANDS = {
  heading: cycleHeading,
  bold: toggleSpan("**"),
  italic: toggleSpan("_"),
  link: insertLink,
  bullets: toggleLines("- "),
  numbers: toggleLines("1. "),
  quote: toggleLines("> "),
  code: toggleCode,
  footnote: insertFootnote,
  undo,
  redo,
} satisfies Record<string, Command>;

export type CommandName = keyof typeof COMMANDS;

interface Options {
  parent: HTMLElement;
  text: string;
  onChange(text: string): void;
  onImages(files: File[]): void;
  findImage(url: string): string | null;
  /** How much of the window is covered at the top and the bottom, to keep the caret out of there. */
  covered(): { top: number; bottom: number };
}

const images = (data: DataTransfer | null) =>
  [...(data?.files ?? [])].filter((file) => file.type.startsWith("image/"));

export function createEditor({ parent, text, onChange, onImages, findImage, covered }: Options) {
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: text,
      extensions: [
        history(),
        keymap.of([
          ...markdownKeymap,
          { key: "Mod-Shift-z", run: redo, preventDefault: true },
          ...historyKeymap,
          ...standardKeymap,
        ]),
        livePreview(findImage),
        placeholder("Write in Markdown"),
        EditorView.lineWrapping,
        EditorView.scrollMargins.of(covered),
        EditorView.contentAttributes.of({
          "aria-label": "Post",
          autocapitalize: "sentences",
          autocorrect: "on",
          spellcheck: "true",
        }),
        EditorView.domEventHandlers({
          paste(event, target) {
            const files = images(event.clipboardData);
            if (files.length) {
              onImages(files);
              return true;
            }
            // An address pasted over text makes that text a link.
            const url = event.clipboardData?.getData("text/plain").trim() ?? "";
            const { from, to } = target.state.selection.main;
            const selected = target.state.sliceDoc(from, to);
            if (!selected.trim() || selected.includes("\n") || !LONE_URL.test(url)) return false;
            insert(`[${selected}](${linkDestination(url)})`);
            return true;
          },
          drop(event, target) {
            const files = images(event.dataTransfer);
            if (!files.length) return false;
            const at = target.posAtCoords({ x: event.clientX, y: event.clientY });
            if (at !== null) target.dispatch({ selection: { anchor: at } });
            onImages(files);
            return true;
          },
        }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) onChange(update.state.doc.toString());
        }),
      ],
    }),
  });

  const insert = (markdown: string) =>
    view.dispatch(view.state.replaceSelection(markdown), {
      userEvent: "input.paste",
      scrollIntoView: true,
    });

  return {
    run(name: CommandName) {
      COMMANDS[name](view);
      view.focus();
    },
    /** Adds a picture in a paragraph of its own, and selects its description to be replaced. */
    insertImage(url: string) {
      const { doc, selection } = view.state;
      const { from, to } = selection.main;
      const before = doc.sliceString(0, from);
      const after = doc.sliceString(to);
      const lead = !before.trim() || before.endsWith("\n\n") ? "" : before.endsWith("\n") ? "\n" : "\n\n";
      const tail = after.startsWith("\n\n") ? "" : after.startsWith("\n") ? "\n" : "\n\n";
      const alt = "Describe the image";
      const start = from + lead.length + 2;
      view.dispatch({
        changes: { from, to, insert: `${lead}![${alt}](${url})${tail}` },
        selection: { anchor: start, head: start + alt.length },
        userEvent: "input.paste",
        scrollIntoView: true,
      });
      view.focus();
    },
    /** Moves to the start of a line, counted from 1. */
    goToLine(line: number) {
      const { doc } = view.state;
      const { from } = doc.line(Math.min(Math.max(line, 1), doc.lines));
      view.dispatch({ selection: { anchor: from }, scrollIntoView: true });
      view.focus();
    },
    destroy: () => view.destroy(),
  };
}

export type Editor = ReturnType<typeof createEditor>;
