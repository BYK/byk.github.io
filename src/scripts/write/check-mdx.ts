/** Finds what would stop an .mdx post from building. Loaded only for those, since it brings a parser. */
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfm } from "micromark-extension-gfm";
import { mdxjs } from "micromark-extension-mdxjs";

export function checkMdx(source: string): { message: string; line?: number } | null {
  try {
    fromMarkdown(source, { extensions: [gfm(), mdxjs()] });
    return null;
  } catch (error) {
    const { reason, message, line } = error as Error & { reason?: string; line?: number };
    return { message: reason ?? message, line };
  }
}
