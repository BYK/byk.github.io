/**
 * Comments for sites that live anywhere.
 *
 * A comment is a record in the commenter's own atproto account. This Worker
 * only keeps a cache of the ones attached to your pages, and decides which to
 * show. A page is a standard.site document in the site owner's account. It holds no passwords and trusts no caller: a request can only say
 * "look at this record", and the Worker reads the record from its owner's
 * server. Approvals work the same way. They are records in the site owner's
 * account, which nobody else can write to.
 */
import {
  Gone,
  getJson,
  getRecord,
  isDid,
  listRecords,
  parseAtUri,
  resolveHandle,
  resolveIdentity,
  type AtUri,
} from "./atproto";
import { POST, findPosts, type Post } from "./bluesky";

interface Env {
  DB: D1Database;
  LIMITER?: RateLimit;
  OWNER_DID: string;
  SITES: string;
  COLLECTION: string;
  OVERRIDES: string;
  DECISIONS: string;
  BACKLINKS_URL?: string;
  BLUESKY_URL?: string;
  NOTIFY_URL?: string;
}

interface Comment {
  uri: string;
  did: string;
  handle: string | null;
  subject: string;
  parent: string | null;
  text: string;
  created_at: string;
}

type Status = "shown" | "pending" | "hidden";

const MAX_TEXT = 3000;
const MAX_PENDING_PER_PERSON = 5;
const SYNC_INTERVAL = 10 * 60_000;
const DOCUMENT_INTERVAL = 24 * 60 * 60_000;
const DOCUMENT = "site.standard.document";
const PUBLICATION = "site.standard.publication";
// Checking one comment takes up to four requests; the free plan allows 50.
const SYNC_BATCH = 5;
const RECHECK_BATCH = 8;
const SHARED_INTERVAL = 15 * 60_000;

/** A problem worth telling the caller about. */
class Refused extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST",
  "access-control-allow-headers": "content-type",
  "access-control-max-age": "86400",
};

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { ...CORS, "cache-control": "no-store" } });

// ?1 is always the owner. Block beats trust, and the owner needs no approval.
const STATUS = `CASE
  WHEN c.did = ?1 THEN CASE
    WHEN EXISTS (SELECT 1 FROM decisions WHERE action = 'hide' AND target = c.uri)
    THEN 'hidden' ELSE 'shown' END
  WHEN EXISTS (SELECT 1 FROM decisions
    WHERE (action = 'hide' AND target = c.uri) OR (action = 'block' AND target = c.did))
    THEN 'hidden'
  WHEN EXISTS (SELECT 1 FROM decisions WHERE action = 'trust' AND target = c.did)
    THEN 'shown'
  ELSE 'pending' END`;
// Comments and Bluesky posts side by side. Both have the columns that STATUS and FIELDS use.
const EVERYTHING = `(SELECT uri, did, handle, subject, parent, text, created_at FROM comments
  UNION ALL SELECT uri, did, handle, subject, parent, text, created_at FROM posts)`;
const FIELDS = "c.uri, c.did, c.handle, c.subject, c.parent, c.text, c.created_at";

/** The URL if it is on one of our sites and in canonical form, otherwise null. */
function ownPage(env: Env, value: unknown): string | null {
  if (typeof value !== "string" || value.length > 1000) return null;
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  const sites = env.SITES.split(",").map((site) => site.trim());
  return sites.includes(url.origin) && url.origin + url.pathname === value ? value : null;
}

/** Where one of the owner's documents is on the web, or null if it is not one we show. */
async function documentUrl(env: Env, value: unknown): Promise<string | null> {
  const at = parseAtUri(value);
  if (!at || at.did !== env.OWNER_DID || at.collection !== DOCUMENT) return null;
  const known = await env.DB.prepare("SELECT url, checked_at FROM documents WHERE uri = ?")
    .bind(at.uri)
    .first<{ url: string; checked_at: number }>();
  if (known && Date.now() - known.checked_at < DOCUMENT_INTERVAL) return known.url;

  let url: string | null = null;
  try {
    const { pds } = await resolveIdentity(at.did);
    const { site, path } = await getRecord(pds, at);
    // A document names its publication, or gives the address of its site directly.
    const publication = parseAtUri(site);
    const base =
      publication?.did === env.OWNER_DID && publication.collection === PUBLICATION
        ? (await getRecord(pds, publication)).url
        : site;
    url = ownPage(env, `${String(base).replace(/\/$/, "")}${path ?? "/"}`);
  } catch (error) {
    if (!(error instanceof Gone)) {
      if (!known) throw error;
      console.warn("document", at.uri, error);
      return known.url;
    }
  }
  await (url
    ? env.DB.prepare("INSERT OR REPLACE INTO documents (uri, url, checked_at) VALUES (?, ?, ?)").bind(
        at.uri,
        url,
        Date.now(),
      )
    : env.DB.prepare("DELETE FROM documents WHERE uri = ?").bind(at.uri)
  ).run();
  return url;
}

/** A page is its document's address, or one below it, such as a photo in an album. */
const covers = (document: string, page: string) =>
  page === document || page.startsWith(document.endsWith("/") ? document : `${document}/`);

async function statusOf(env: Env, uri: string): Promise<Status | null> {
  return env.DB.prepare(`SELECT ${STATUS} AS status FROM comments c WHERE c.uri = ?2`)
    .bind(env.OWNER_DID, uri)
    .first<Status>("status");
}

/** Read a comment from its author's account and bring the cache in line with it. */
async function ingest(env: Env, at: AtUri): Promise<Status | "gone"> {
  if (at.collection !== env.COLLECTION) throw new Refused("Not a comment on this site.");

  let handle: string | null;
  let record: Record<string, unknown>;
  try {
    const identity = await resolveIdentity(at.did);
    handle = identity.handle;
    record = await getRecord(identity.pds, at);
  } catch (error) {
    if (!(error instanceof Gone)) throw error;
    await env.DB.prepare("DELETE FROM comments WHERE uri = ?").bind(at.uri).run();
    return "gone";
  }

  const document = await documentUrl(env, record.thread);
  // Our own addition to the record. Other apps see a comment on the document as a whole.
  const subject = record.page === undefined ? document : ownPage(env, record.page);
  const text = typeof record.textContent === "string" ? record.textContent.trim() : "";
  const created = Date.parse(String(record.createdAt));
  const parent = parseAtUri(record.replyTo);
  const problem = !document || !subject || !covers(document, subject)
    ? "This comment is not for a page on this site."
    : !text || text.length > MAX_TEXT
      ? `Comments must be between 1 and ${MAX_TEXT} characters.`
      : Number.isNaN(created)
        ? "This comment has no valid date."
        : null;
  if (problem) {
    // It may have been fine before an edit.
    await env.DB.prepare("DELETE FROM comments WHERE uri = ?").bind(at.uri).run();
    throw new Refused(problem);
  }

  const before = await statusOf(env, at.uri);
  if (!before) {
    const { waiting } = (await env.DB.prepare(
      `SELECT COUNT(*) AS waiting FROM comments c WHERE c.did = ?2 AND ${STATUS} = 'pending'`,
    )
      .bind(env.OWNER_DID, at.did)
      .first<{ waiting: number }>())!;
    if (waiting >= MAX_PENDING_PER_PERSON) {
      throw new Refused("You already have several comments waiting for approval.", 429);
    }
  }

  await env.DB.prepare(
    `INSERT INTO comments (uri, did, handle, subject, parent, text, created_at, checked_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
     ON CONFLICT (uri) DO UPDATE SET
       handle = ?3, subject = ?4, parent = ?5, text = ?6, checked_at = ?8`,
  )
    .bind(
      at.uri,
      at.did,
      handle,
      subject,
      parent?.collection === env.COLLECTION ? parent.uri : null,
      text,
      // Authors choose their own dates, so at least keep them out of the future.
      new Date(Math.min(created, Date.now())).toISOString(),
      Date.now(),
    )
    .run();

  const status = (await statusOf(env, at.uri))!;
  if (!before && status === "pending") await notify(env, handle ?? at.did, subject!, text);
  return status;
}

async function notify(env: Env, who: string, subject: string, text: string) {
  if (!env.NOTIFY_URL) return;
  try {
    await fetch(env.NOTIFY_URL, {
      method: "POST",
      body: `Comment from ${who} is waiting for approval\n${subject}\n\n${text.slice(0, 500)}`,
      signal: AbortSignal.timeout(5000),
    });
  } catch (error) {
    console.warn("notify failed", error);
  }
}

/** Pick up comments that were made without telling us, from another app say. */
async function syncPage(env: Env, thread: string) {
  if (!env.BACKLINKS_URL) return;
  const last = await env.DB.prepare("SELECT at FROM synced WHERE subject = ?")
    .bind(thread)
    .first<number>("at");
  if (last && Date.now() - last < SYNC_INTERVAL) return;
  await env.DB.prepare("INSERT OR REPLACE INTO synced (subject, at) VALUES (?, ?)")
    .bind(thread, Date.now())
    .run();

  const query = new URLSearchParams({
    subject: thread,
    source: `${env.COLLECTION}:thread`,
    limit: "100",
  });
  const page = await getJson(
    `${env.BACKLINKS_URL}/xrpc/blue.microcosm.links.getBacklinks?${query}`,
    { accept: "application/json" },
  );
  const found = (page.records ?? [])
    .map((r: any) => parseAtUri(`at://${r.did}/${r.collection}/${r.rkey}`))
    .filter(Boolean) as AtUri[];
  if (!found.length) return;

  const { results } = await env.DB.prepare(
    `SELECT value AS uri FROM json_each(?)
     WHERE value NOT IN (SELECT uri FROM comments) AND value NOT IN (SELECT uri FROM rejected)
     LIMIT ${SYNC_BATCH}`,
  )
    .bind(JSON.stringify(found.map((at) => at.uri)))
    .all<{ uri: string }>();
  for (const { uri } of results) {
    try {
      await ingest(env, parseAtUri(uri)!);
    } catch (error) {
      if (!(error instanceof Refused) || error.status !== 400) {
        console.warn("sync", uri, error);
        continue;
      }
      await env.DB.prepare("INSERT OR IGNORE INTO rejected (uri) VALUES (?)").bind(uri).run();
    }
  }
}

/** Pick up Bluesky posts that link to the page. Writes only what changed since last time. */
async function syncPosts(env: Env, subject: string) {
  if (!env.BACKLINKS_URL || !env.BLUESKY_URL) return;
  const last = await env.DB.prepare("SELECT at FROM shared WHERE subject = ?")
    .bind(subject)
    .first<number>("at");
  if (last && Date.now() - last < SHARED_INTERVAL) return;
  await env.DB.prepare("INSERT OR REPLACE INTO shared (subject, at) VALUES (?, ?)")
    .bind(subject, Date.now())
    .run();

  // If any of this fails it throws, which leaves the posts we already have alone.
  const posts = await findPosts(env.BACKLINKS_URL, env.BLUESKY_URL, subject);
  const { results } = await env.DB.prepare(
    `SELECT uri, did, handle, parent, text, created_at, linked, likes, reposts
     FROM posts WHERE subject = ?`,
  )
    .bind(subject)
    .all<Post>();
  const before = new Map(results.map((post) => [post.uri, post]));
  const same = (a: Post, b?: Post) =>
    b && (Object.keys(a) as (keyof Post)[]).every((key) => a[key] === b[key]);

  const statements = posts
    .filter((post) => !same(post, before.get(post.uri)))
    .map((p) =>
      env.DB.prepare(
        `INSERT OR REPLACE INTO posts
           (subject, uri, did, handle, parent, text, created_at, linked, likes, reposts)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        subject, p.uri, p.did, p.handle, p.parent, p.text, p.created_at, p.linked, p.likes, p.reposts,
      ),
    );
  const now = new Set(posts.map((post) => post.uri));
  for (const uri of before.keys()) {
    if (now.has(uri)) continue;
    statements.push(
      env.DB.prepare("DELETE FROM posts WHERE subject = ? AND uri = ?").bind(subject, uri),
    );
  }
  if (statements.length) await env.DB.batch(statements);

  const added = new Set(posts.filter((post) => !before.has(post.uri)).map((post) => post.uri));
  if (!added.size || !env.NOTIFY_URL) return;
  const waiting = await env.DB.prepare(
    `SELECT ${FIELDS} FROM posts c WHERE c.subject = ?2 AND ${STATUS} = 'pending'`,
  )
    .bind(env.OWNER_DID, subject)
    .all<Comment>();
  const fresh = waiting.results.filter((c) => added.has(c.uri));
  if (fresh.length) {
    const who = fresh[0].handle ?? fresh[0].did;
    const others = fresh.length > 1 ? ` and ${fresh.length - 1} more` : "";
    await notify(env, `${who}${others} on Bluesky`, subject, fresh[0].text);
  }
}

/** Hiding a comment is a garden.msg override. Approving or blocking a person is our own record. */
function parseDecision(env: Env, collection: string, record: Record<string, unknown>) {
  const { action } = record;
  const target = collection === env.OVERRIDES ? record.subject : record.target;
  const valid =
    collection === env.OVERRIDES
      ? action === "hide" && [env.COLLECTION, POST].includes(parseAtUri(target)?.collection ?? "")
      : (action === "trust" || action === "block") && isDid(target);
  return valid ? { action: action as string, target: target as string } : null;
}

const saveDecision = (env: Env, uri: string, decision: { action: string; target: string }) =>
  env.DB.prepare("INSERT OR REPLACE INTO decisions (uri, action, target) VALUES (?, ?, ?)").bind(
    uri,
    decision.action,
    decision.target,
  );

/** Apply, or undo, one decision after reading it from the owner's account. */
async function ingestDecision(env: Env, at: AtUri) {
  if (at.did !== env.OWNER_DID || ![env.OVERRIDES, env.DECISIONS].includes(at.collection)) {
    throw new Refused("Only the site owner can moderate.", 403);
  }
  const { pds } = await resolveIdentity(at.did);
  try {
    const decision = parseDecision(env, at.collection, await getRecord(pds, at));
    if (!decision) throw new Refused("Not a valid decision.");
    await saveDecision(env, at.uri, decision).run();
  } catch (error) {
    if (!(error instanceof Gone)) throw error;
    await env.DB.prepare("DELETE FROM decisions WHERE uri = ?").bind(at.uri).run();
  }
}

/** Make the cached decisions match the owner's account exactly. */
async function reconcileDecisions(env: Env) {
  const { pds } = await resolveIdentity(env.OWNER_DID);
  const statements = [env.DB.prepare("DELETE FROM decisions")];
  for (const collection of [env.OVERRIDES, env.DECISIONS]) {
    for (const { uri, value } of await listRecords(pds, env.OWNER_DID, collection)) {
      const decision = parseDecision(env, collection, value);
      if (decision) statements.push(saveDecision(env, uri, decision));
    }
  }
  await env.DB.batch(statements);
}

/** Notice edits, deletions, closed accounts and changed handles. */
async function recheckOldest(env: Env) {
  const { results } = await env.DB.prepare(
    "SELECT uri FROM comments ORDER BY checked_at LIMIT ?",
  )
    .bind(RECHECK_BATCH)
    .all<{ uri: string }>();
  for (const { uri } of results) {
    try {
      await ingest(env, parseAtUri(uri)!);
    } catch (error) {
      if (error instanceof Refused) continue;
      console.warn("recheck", uri, error);
      // Their server is down. Keep the comment and move on to others.
      await env.DB.prepare("UPDATE comments SET checked_at = ? WHERE uri = ?")
        .bind(Date.now(), uri)
        .run();
    }
  }
}

async function readUri(request: Request): Promise<AtUri> {
  const body = (await request.json().catch(() => null)) as { uri?: unknown } | null;
  const at = parseAtUri(body?.uri);
  if (!at) throw new Refused("Expected a record address.");
  return at;
}

async function handle(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const route = `${request.method} ${url.pathname}`;
  const settings = {
    owner: env.OWNER_DID,
    collection: env.COLLECTION,
    overrideCollection: env.OVERRIDES,
    decisionCollection: env.DECISIONS,
  };
  const allowed = async () =>
    !env.LIMITER ||
    (await env.LIMITER.limit({ key: request.headers.get("cf-connecting-ip") ?? "" })).success;

  switch (route) {
    case "GET /comments": {
      const subject = ownPage(env, url.searchParams.get("subject"));
      if (!subject) throw new Refused("Comments are not enabled for that address.");
      const thread = url.searchParams.get("thread");
      // A new album has no document until the site is next published. Nor should an unreachable
      // server stop people reading the comments that are already here.
      const found = await documentUrl(env, thread).catch((error) => {
        console.warn("document", thread, error);
        return null;
      });
      const document = found && covers(found, subject) ? found : null;
      const { results } = await env.DB.prepare(
        `SELECT ${FIELDS}, ${STATUS} AS status FROM comments c
         WHERE c.subject = ?2 ORDER BY c.created_at`,
      )
        .bind(env.OWNER_DID, subject)
        .all<Comment & { status: Status }>();
      const posts = (
        await env.DB.prepare(
          `SELECT ${FIELDS}, c.linked, c.likes, c.reposts, ${STATUS} AS status FROM posts c
           WHERE c.subject = ?2 ORDER BY c.created_at`,
        )
          .bind(env.OWNER_DID, subject)
          .all<Comment & Post & { status: Status }>()
      ).results;
      // Likes say nothing by themselves, so they count before the post is approved.
      const counted = posts.filter((p) => p.linked && p.status !== "hidden");
      ctx.waitUntil(
        (async () => {
          if (!document || !(await allowed())) return;
          await syncPage(env, thread!).catch((error) => console.warn("sync", subject, error));
          await syncPosts(env, subject);
        })().catch((error) => console.warn("bluesky", subject, error)),
      );
      return json({
        ...settings,
        document,
        comments: results
          .filter((c) => c.status === "shown")
          .map(({ status, ...comment }) => comment),
        pending: [...results, ...posts].filter((c) => c.status === "pending").length,
        bluesky: {
          likes: counted.reduce((sum, p) => sum + p.likes, 0),
          reposts: counted.reduce((sum, p) => sum + p.reposts, 0),
          posts: posts
            .filter((p) => p.status === "shown")
            .map(({ status, linked, reposts, ...post }) => post),
        },
      });
    }

    // How many comments each page under an address has, to label a gallery in one request.
    case "GET /counts": {
      const under = ownPage(env, url.searchParams.get("under"));
      if (!under?.endsWith("/")) throw new Refused("Comments are not enabled for that address.");
      const { results } = await env.DB.prepare(
        `SELECT c.subject, COUNT(*) AS count FROM ${EVERYTHING} c
         WHERE c.subject > ?2 AND c.subject < ?3 AND ${STATUS} = 'shown' GROUP BY c.subject`,
      )
        // "0" is the character after "/", so this is everything that starts with `under`.
        .bind(env.OWNER_DID, under, `${under.slice(0, -1)}0`)
        .all<{ subject: string; count: number }>();
      return json(Object.fromEntries(results.map((r) => [r.subject, r.count])));
    }

    // Post, edit and delete all look the same from here: "this record changed".
    case "POST /comments": {
      if (!(await allowed())) throw new Refused("Too many requests, try again shortly.", 429);
      return json({ status: await ingest(env, await readUri(request)) });
    }

    // Everything in here is already public in the accounts it came from.
    case "GET /queue": {
      const pending = await env.DB.prepare(
        `SELECT ${FIELDS} FROM ${EVERYTHING} c WHERE ${STATUS} = 'pending'
         ORDER BY c.created_at DESC LIMIT 100`,
      )
        .bind(env.OWNER_DID)
        .all<Comment>();
      const decisions = await env.DB.prepare(
        `SELECT d.uri, d.action, d.target, MAX(c.handle) AS handle, MAX(c.text) AS text
         FROM decisions d LEFT JOIN ${EVERYTHING} c ON c.uri = d.target OR c.did = d.target
         GROUP BY d.uri ORDER BY d.uri DESC LIMIT 200`,
      ).all();
      return json({ ...settings, pending: pending.results, decisions: decisions.results });
    }

    case "POST /decisions": {
      if (!(await allowed())) throw new Refused("Too many requests, try again shortly.", 429);
      await ingestDecision(env, await readUri(request));
      return json({ ok: true });
    }

    // Lets the widget sign people in without sending their handle to Bluesky.
    case "GET /xrpc/com.atproto.identity.resolveHandle": {
      if (!(await allowed())) throw new Refused("Too many requests, try again shortly.", 429);
      const did = await resolveHandle(url.searchParams.get("handle") ?? "");
      return did
        ? json({ did })
        : json({ error: "InvalidRequest", message: "Unable to resolve handle" }, 400);
    }
  }
  return json({ error: "Not found" }, 404);
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    try {
      return await handle(request, env, ctx);
    } catch (error) {
      if (error instanceof Refused) return json({ error: error.message }, error.status);
      console.error(error);
      return json({ error: "Could not reach that account's server. Try again shortly." }, 502);
    }
  },
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        await reconcileDecisions(env).catch((error) => console.warn("decisions", error));
        await recheckOldest(env);
      })(),
    );
  },
} satisfies ExportedHandler<Env>;
