/**
 * From Stormbox (https://github.com/BYK/stormbox), under the Mozilla Public License 2.0, as are the
 * other files in this folder. Changed to read what Astro reads, not what suits an email.
 */
import type { Nodes, Root } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

const SYNTAX = [gfm()];
// Without the transform that links addresses after parsing: it adds nodes without offsets, and
// the tokenizer already finds nearly all of them.
const TREE = gfmFromMarkdown().map((extension) => ({ ...extension, transforms: [] }));

export const parseMarkdown = (source: string): Root =>
  fromMarkdown(source, { extensions: SYNTAX, mdastExtensions: TREE });

/** Source offsets of a parsed node. */
export const nodeRange = (node: Nodes) => ({
  from: node.position?.start.offset ?? 0,
  to: node.position?.end.offset ?? 0,
});
