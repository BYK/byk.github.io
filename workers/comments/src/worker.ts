/**
 * Comments for sites that live anywhere.
 *
 * A comment is a record in the commenter's own atproto account. This Worker
 * only keeps a cache of the ones that point at your pages, and decides which to
 * show. It holds no passwords and trusts no caller: a request can only say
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
  DECISIONS: string;
  BACKLINKS_URL?: string;
  BLUESKY_URL?: string;
  NOTIFY_URL?: string;
}

interface Comment {
  uri: string;
  cid: string;
  did: string;
  handle: string | null;
  subject: string;
  parent: string | null;
  text: string;
  created_at: string;
}

type Status = "shown" | "pending" | "hidden";

const MAX_TEXT = 1000;
const MAX_TEXT_BYTES = 4096;
const MAX_SUBJECT = 512;
const MAX_PENDING_PER_PERSON = 5;
const SYNC_INTERVAL = 10 * 60_000;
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

/** Counted the way a reader would, so that an emoji is one character. */
const tooLong = (text: string) =>
  new TextEncoder().encode(text).length > MAX_TEXT_BYTES ||
  [...new Intl.Segmenter().segment(text)].length > MAX_TEXT;

/** The URL if it is on one of our sites and in canonical form, otherwise null. */
function ownPage(env: Env, value: unknown): string | null {
  if (typeof value !== "string" || value.length > MAX_SUBJECT) return null;
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  const sites = env.SITES.split(",").map((site) => site.trim());
  return sites.includes(url.origin) && url.origin + url.pathname === value ? value : null;
}

async function pageExists(env: Env, subject: string): Promise<boolean> {
  const known = await env.DB.prepare(
    "SELECT 1 FROM comments WHERE subject = ?1 UNION SELECT 1 FROM synced WHERE subject = ?1",
  )
    .bind(subject)
    .first();
  if (known) return true;
  const res = await fetch(subject, {
    method: "HEAD",
    redirect: "manual",
    signal: AbortSignal.timeout(5000),
  });
  return res.status === 200;
}

async function statusOf(env: Env, uri: string): Promise<Status | null> {
  return env.DB.prepare(`SELECT ${STATUS} AS status FROM comments c WHERE c.uri = ?2`)
    .bind(env.OWNER_DID, uri)
    .first<Status>("status");
}

/** Read a comment from its author's account and bring the cache in line with it. */
async function ingest(env: Env, at: AtUri): Promise<Status | "gone"> {
  if (at.collection !== env.COLLECTION) throw new Refused("Not a comment on this site.");

  let handle: string | null;
  let cid: string;
  let record: Record<string, unknown>;
  try {
    const identity = await resolveIdentity(at.did);
    handle = identity.handle;
    ({ cid, value: record } = await getRecord(identity.pds, at));
  } catch (error) {
    if (!(error instanceof Gone)) throw error;
    await env.DB.prepare("DELETE FROM comments WHERE uri = ?").bind(at.uri).run();
    return "gone";
  }

  const subject = ownPage(env, record.subject);
  const text = typeof record.text === "string" ? record.text.trim() : "";
  const created = Date.parse(String(record.createdAt));
  const parent = parseAtUri((record.parent as { uri?: unknown } | undefined)?.uri);
  const problem = !subject
    ? "This comment is for a page on another site."
    : !text || tooLong(text)
      ? `Comments must be between 1 and ${MAX_TEXT} characters.`
      : Number.isNaN(created)
        ? "This comment has no valid date."
        : !(await pageExists(env, subject))
          ? "That page does not exist."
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
    `INSERT INTO comments (uri, did, handle, subject, parent, text, created_at, checked_at, cid)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
     ON CONFLICT (uri) DO UPDATE SET
       handle = ?3, subject = ?4, parent = ?5, text = ?6, checked_at = ?8, cid = ?9`,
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
      cid,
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
async function syncPage(env: Env, subject: string) {
  if (!env.BACKLINKS_URL) return;
  const last = await env.DB.prepare("SELECT at FROM synced WHERE subject = ?")
    .bind(subject)
    .first<number>("at");
  if (last && Date.now() - last < SYNC_INTERVAL) return;
  if (!last && !(await pageExists(env, subject))) return;
  await env.DB.prepare("INSERT OR REPLACE INTO synced (subject, at) VALUES (?, ?)")
    .bind(subject, Date.now())
    .run();

  const query = new URLSearchParams({
    subject,
    source: `${env.COLLECTION}:subject`,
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
  if (!last && !(await pageExists(env, subject))) return;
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

function parseDecision(env: Env, record: Record<string, unknown>) {
  const { action, target } = record;
  const valid =
    action === "hide"
      ? [env.COLLECTION, POST].includes(parseAtUri(target)?.collection ?? "")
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
  if (at.did !== env.OWNER_DID || at.collection !== env.DECISIONS) {
    throw new Refused("Only the site owner can moderate.", 403);
  }
  const { pds } = await resolveIdentity(at.did);
  try {
    const decision = parseDecision(env, (await getRecord(pds, at)).value);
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
  const records = await listRecords(pds, env.OWNER_DID, env.DECISIONS);
  const statements = [env.DB.prepare("DELETE FROM decisions")];
  for (const { uri, value } of records) {
    const decision = parseDecision(env, value);
    if (decision) statements.push(saveDecision(env, uri, decision));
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
    decisionCollection: env.DECISIONS,
  };
  const allowed = async () =>
    !env.LIMITER ||
    (await env.LIMITER.limit({ key: request.headers.get("cf-connecting-ip") ?? "" })).success;

  switch (route) {
    case "GET /comments": {
      const subject = ownPage(env, url.searchParams.get("subject"));
      if (!subject) throw new Refused("Comments are not enabled for that address.");
      const { results } = await env.DB.prepare(
        `SELECT ${FIELDS}, c.cid, ${STATUS} AS status FROM comments c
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
          if (!(await allowed())) return;
          await syncPage(env, subject).catch((error) => console.warn("sync", subject, error));
          await syncPosts(env, subject);
        })().catch((error) => console.warn("bluesky", subject, error)),
      );
      return json({
        ...settings,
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
