/**
 * The pages people comment on. Comments are attached to a page's standard.site document, and
 * the page says which one that is, the way standard.site verifies documents:
 *
 *   <link rel="site.standard.document" href="at://…">
 *
 * A comment can come before the document, because its address is known in advance. Pages that
 * nothing else writes a document for can ask us to, from the page's own title and picture:
 *
 *   <meta name="site-comments:record" content="always">     as soon as we see the page
 *   <meta name="site-comments:record" content="commented">  once it has a comment to show
 */
import { Gone, getRecord, parseAtUri, resolveIdentity } from "./atproto";
import { DOCUMENT, PUBLICATION, STATUS, ownPage, type Env } from "./common";
import { deleteDocument, isConnected, putDocument, uploadImage } from "./connect";

const DAY = 24 * 60 * 60_000;
const RETRY_AFTER = 5 * 60_000;
const MAX_IMAGE = 1_000_000;

interface Page {
  thread: string;
  publication: string;
  record: "always" | "commented" | null;
  title: string;
  description: string;
  image: string;
}

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (html: string) =>
  html.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (all, dec, hex, name) =>
    name ? (NAMED[name] ?? all) : String.fromCodePoint(dec ? Number(dec) : parseInt(hex, 16)),
  );

/** What a page says about itself, or null if there is no such page. */
async function readPage(url: string): Promise<Page | null> {
  const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(5000) });
  if (res.status >= 500 || res.status === 429) throw new Error(`${url}: HTTP ${res.status}`);
  if (res.status !== 200) return null;
  const found: Record<string, string> = {};
  await new HTMLRewriter()
    .on("head link[rel], head meta, link[rel^='site.standard.'], meta[property], meta[name]", {
      element(element) {
        const name =
          element.getAttribute("rel") ??
          element.getAttribute("property") ??
          element.getAttribute("name");
        const value = element.getAttribute("href") ?? element.getAttribute("content");
        if (name && value) found[name] ??= decode(value);
      },
    })
    .transform(res)
    .arrayBuffer();
  const record = found["site-comments:record"];
  return {
    thread: found[DOCUMENT] ?? "",
    publication: found[PUBLICATION] ?? "",
    record: record === "always" || record === "commented" ? record : null,
    title: found["og:title"] ?? "",
    description: found["og:description"] ?? "",
    image: found["og:image"] ?? "",
  };
}

/**
 * The page that a comment thread belongs to, or null if it is not one of ours. `candidate` is
 * where the caller says it is, which the page has to confirm.
 */
export async function threadPage(
  env: Env,
  thread: unknown,
  candidate?: unknown,
): Promise<string | null> {
  const at = parseAtUri(thread);
  if (!at || at.did !== env.OWNER_DID || at.collection !== DOCUMENT) return null;
  const known = await env.DB.prepare("SELECT url FROM documents WHERE uri = ?")
    .bind(at.uri)
    .first<string>("url");
  if (known) return known;
  const url = ownPage(env, candidate);
  const page = url && (await readPage(url));
  if (!page || page.thread !== at.uri) return null;
  await env.DB.prepare(
    "INSERT OR IGNORE INTO documents (uri, url, checked_at, record) VALUES (?, ?, ?, ?)",
  )
    .bind(at.uri, url, Date.now(), page.record)
    .run();
  return url;
}

/** Write or update a page's document. Leaves it alone if it already says the same. */
async function writeDocument(env: Env, uri: string, url: string, page: Page) {
  const at = parseAtUri(uri)!;
  const publication = parseAtUri(page.publication);
  if (publication?.did !== env.OWNER_DID || publication.collection !== PUBLICATION || !page.title) {
    throw new Error(`${url}: needs a title and a link to its publication`);
  }
  const { pds } = await resolveIdentity(env.OWNER_DID);
  const before = await getRecord(pds, at).catch((error) => {
    if (error instanceof Gone) return null;
    throw error;
  });
  if (before?.title === page.title && (before.description ?? "") === page.description) return;
  const now = new Date().toISOString();
  const cover = await copyImage(env, page.image).catch((error) => {
    console.warn("cover", url, error);
    return null;
  });
  await putDocument(env, at.rkey, {
    $type: DOCUMENT,
    site: publication.uri,
    path: new URL(url).pathname,
    title: page.title,
    ...(page.description && { description: page.description }),
    ...(cover && { coverImage: cover }),
    publishedAt: before?.publishedAt ?? now,
    ...(before && { updatedAt: now }),
  });
}

async function copyImage(env: Env, url: string) {
  if (!url || !ownPage(env, url)) return null;
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  const type = res.headers.get("content-type") ?? "";
  if (!res.ok || !type.startsWith("image/")) throw new Error(`HTTP ${res.status} ${type}`);
  const image = await res.arrayBuffer();
  if (image.byteLength > MAX_IMAGE) throw new Error("too large");
  return uploadImage(env, image, type);
}

/** Write a document that a page is waiting for. Cheap when there is none, and then says false. */
export async function recordPages(env: Env): Promise<boolean> {
  const now = Date.now();
  const waiting = await env.DB.prepare(
    `SELECT uri, url FROM documents d
     WHERE recorded = 0 AND tried_at < ?2 AND (record = 'always' OR (record = 'commented'
       AND EXISTS (SELECT 1 FROM comments c WHERE c.subject = d.url AND ${STATUS} = 'shown')))
     LIMIT 1`,
  )
    .bind(env.OWNER_DID, now - RETRY_AFTER)
    .first<{ uri: string; url: string }>();
  if (!waiting || !(await isConnected(env))) return false;
  const { uri, url } = waiting;
  // Two visits at once should not both do this.
  const claim = await env.DB.prepare(
    "UPDATE documents SET tried_at = ?1 WHERE uri = ?2 AND tried_at < ?3",
  )
    .bind(now, uri, now - RETRY_AFTER)
    .run();
  if (!claim.meta.changes) return false;
  try {
    const page = await readPage(url);
    if (page?.thread !== uri) return true;
    await writeDocument(env, uri, url, page);
    await env.DB.prepare("UPDATE documents SET recorded = 1 WHERE uri = ?").bind(uri).run();
  } catch (error) {
    console.warn("record", url, error);
  }
  return true;
}

/** Follow a page that changed, or clean up after one that is gone. */
export async function recheckPages(env: Env) {
  const oldest = await env.DB.prepare(
    "SELECT uri, url, recorded FROM documents WHERE checked_at < ? ORDER BY checked_at LIMIT 1",
  )
    .bind(Date.now() - DAY)
    .first<{ uri: string; url: string; recorded: number }>();
  if (!oldest) return;
  const { uri, url, recorded } = oldest;
  await env.DB.prepare("UPDATE documents SET checked_at = ? WHERE uri = ?").bind(Date.now(), uri).run();
  try {
    const page = await readPage(url);
    if (page?.thread === uri) {
      if (recorded) await writeDocument(env, uri, url, page);
      await env.DB.prepare("UPDATE documents SET record = ? WHERE uri = ?").bind(page.record, uri).run();
      return;
    }
    // Only ever deletes what we wrote ourselves.
    if (recorded) await deleteDocument(env, parseAtUri(uri)!.rkey);
    await env.DB.prepare("DELETE FROM documents WHERE uri = ?").bind(uri).run();
  } catch (error) {
    console.warn("recheck", url, error);
  }
}
