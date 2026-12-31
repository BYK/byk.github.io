/**
 * Comments on a passage. We write them as garden.msg posts with a `target` in the shape that
 * Margin (https://margin.at) uses, and also read the notes people leave on our pages with Margin.
 */
import { parseAtUri, getJson, type AtUri } from "./atproto";
import { pageKey, type Env } from "./common";

export interface Quote {
  exact: string;
  prefix: string;
  suffix: string;
}

const MAX_EXACT = 3000;
const MAX_CONTEXT = 300;

export const isNote = (env: Env, collection: string) => noteTypes(env).includes(collection);

const noteTypes = (env: Env) =>
  (env.NOTES ?? "").split(",").map((type) => type.trim()).filter(Boolean);

/** Which passage of the page a record points at, or null for all of it. */
export function readQuote(target: any, subject: string): Quote | null {
  const selector = target?.selector;
  if (selector?.type !== "TextQuoteSelector" || pageKey(target.source) !== pageKey(subject)) return null;
  const read = (value: unknown) => (typeof value === "string" ? value : "");
  const exact = read(selector.exact).trim();
  if (!exact || exact.length > MAX_EXACT) return null;
  return {
    exact,
    prefix: read(selector.prefix).slice(-MAX_CONTEXT),
    suffix: read(selector.suffix).slice(0, MAX_CONTEXT),
  };
}

/** The page a Margin note is on, if it is one we already know. */
export async function notedPage(env: Env, target: any): Promise<string | null> {
  const key = pageKey(target?.source);
  if (!key) return null;
  return env.DB.prepare("SELECT url FROM documents WHERE url IN (?, ?)")
    .bind(`https://${key}`, `https://${key}/`)
    .first<string>("url");
}

/** Highlights and bookmarks say nothing, so only notes with text count as comments. */
export const noteText = (record: any): unknown => record.body?.value;

/** Margin notes on a page. The index matches addresses exactly, so ask with and without the last slash. */
export async function findNotes(env: Env, subject: string): Promise<AtUri[]> {
  const bare = subject.replace(/\/+$/, "");
  const pages = await Promise.all(
    noteTypes(env).flatMap((type) =>
      [bare, `${bare}/`].map((target) => {
        const query = new URLSearchParams({ subject: target, source: `${type}:target.source`, limit: "100" });
        return getJson(`${env.BACKLINKS_URL}/xrpc/blue.microcosm.links.getBacklinks?${query}`, {
          accept: "application/json",
        });
      }),
    ),
  );
  return pages
    .flatMap((page) => page.records ?? [])
    .map((r: any) => parseAtUri(`at://${r.did}/${r.collection}/${r.rkey}`))
    .filter((at): at is AtUri => at !== null && isNote(env, at.collection));
}
