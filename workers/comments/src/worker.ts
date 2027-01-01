/**
 * Comments for sites that live anywhere.
 *
 * A comment is a record in the commenter's own atproto account. This Worker
 * only keeps a cache of the ones attached to your pages, and decides which to
 * show. See pages.ts for what a page is. It trusts no caller: a request can
 * only say "look at this record", and the Worker reads the record from its
 * owner's server. Approvals work the same way. They are records in the site owner's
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
import { avatar } from "./avatars";
import { POST, findPosts, type Post } from "./bluesky";
import { Refused, STATUS, guestComment, guestPerson, ownPage, type Env } from "./common";
import { clientMetadata, finishConnecting, isConnected, keepAlive, startConnecting } from "./connect";
import { newNonce } from "./evp";
import { deleteLink, findLink, linkOf, saveLink } from "./links";
import { findNotes, isNote, noteText, notedPage, readQuote, type Quote } from "./margin";
import { isOwner, unlock } from "./owner";
import { recheckPages, recordPages, threadPage } from "./pages";
import {
  MAX_PENDING_PER_PERSON,
  MAX_TEXT,
  claim,
  confirmEmail,
  deleteOwn,
  aboutLink,
  emailInstead,
  forgetOld,
  postAsGuest,
  refuse,
  signOut,
  signUp,
} from "./people";
import { finishCheck, startCheck } from "./providers";
import { didDocument } from "./service";

interface Comment {
  uri: string;
  did: string;
  handle: string | null;
  subject: string;
  parent: string | null;
  text: string;
  created_at: string;
  quote: string | null;
  name: string | null;
}

type Status = "shown" | "pending" | "hidden";

const SYNC_INTERVAL = 10 * 60_000;
// Checking one comment takes up to four requests; the free plan allows 50.
const SYNC_BATCH = 5;
const RECHECK_BATCH = 5;
const SHARED_INTERVAL = 15 * 60_000;

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST",
  "access-control-allow-headers": "authorization, content-type",
  "access-control-max-age": "86400",
};

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { ...CORS, "cache-control": "no-store" } });

// Comments and Bluesky posts side by side. Both have the columns that STATUS and FIELDS use.
const EVERYTHING = `(SELECT uri, did, handle, subject, parent, text, created_at, quote, name FROM comments
  UNION ALL SELECT uri, did, handle, subject, parent, text, created_at, NULL, NULL FROM posts)`;
const FIELDS = "c.uri, c.did, c.handle, c.subject, c.parent, c.text, c.created_at";
const OURS = "c.quote, c.name";

/** The passage is stored as JSON. */
const withQuote = <T extends { quote: string | null }>(c: T) => ({
  ...c,
  quote: c.quote && (JSON.parse(c.quote) as Quote),
});

async function statusOf(env: Env, uri: string): Promise<Status | null> {
  return env.DB.prepare(`SELECT ${STATUS} AS status FROM comments c WHERE c.uri = ?2`)
    .bind(env.OWNER_DID, uri)
    .first<Status>("status");
}

/**
 * Read a comment from its author's account and bring the cache in line with it. `page` is where
 * the caller says it belongs, for pages we have not seen before.
 */
async function ingest(env: Env, at: AtUri, page?: unknown): Promise<Status | "gone"> {
  const note = isNote(env, at.collection);
  if (at.collection !== env.COLLECTION && !note) throw new Refused("Not a comment on this site.");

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

  const subject = note
    ? await notedPage(env, record.target)
    : await threadPage(env, record.thread, page);
  const said = note ? noteText(record) : record.textContent;
  const text = typeof said === "string" ? said.trim() : "";
  const quote = subject && readQuote(record.target, subject);
  const created = Date.parse(String(record.createdAt));
  const parent = parseAtUri(record.replyTo);
  // garden.msg can only reply to records, so a reply to a comment that lives here points at its address.
  const source = (record.target as any)?.source;
  const guest = String(source).startsWith(guestComment(env, "")) ? (source as string) : null;
  const problem = !subject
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
    `INSERT INTO comments (uri, did, handle, subject, parent, text, created_at, checked_at, quote)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
     ON CONFLICT (uri) DO UPDATE SET
       handle = ?3, subject = ?4, parent = ?5, text = ?6, checked_at = ?8, quote = ?9`,
  )
    .bind(
      at.uri,
      at.did,
      handle,
      subject,
      parent && (parent.collection === env.COLLECTION || isNote(env, parent.collection))
        ? parent.uri
        : guest,
      text,
      // Authors choose their own dates, so at least keep them out of the future.
      new Date(Math.min(created, Date.now())).toISOString(),
      Date.now(),
      quote && JSON.stringify(quote),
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
async function syncPage(env: Env, thread: string, subject: string) {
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
  found.push(
    ...(await findNotes(env, subject).catch((error) => {
      console.warn("notes", subject, error);
      return [];
    })),
  );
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
      await ingest(env, parseAtUri(uri)!, subject);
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

const canHide = (env: Env, collection: string) =>
  [env.COLLECTION, POST].includes(collection) || isNote(env, collection);

/** Hiding a comment is a garden.msg override. Approving or blocking a person is our own record. */
function parseDecision(env: Env, collection: string, record: Record<string, unknown>) {
  const { action } = record;
  const target = collection === env.OVERRIDES ? record.subject : record.target;
  const comment = String(target).startsWith(guestComment(env, ""));
  // Anybody could use an unconfirmed address, so trusting it is out of the question.
  const confirmed = String(target).startsWith(guestPerson(env, "", true));
  const person = confirmed || String(target).startsWith(guestPerson(env, "", false));
  const valid =
    collection === env.OVERRIDES
      ? action === "hide" && canHide(env, parseAtUri(target)?.collection ?? "")
      : comment
        ? action === "hide" || action === "show"
        : (action === "trust" && (isDid(target) || confirmed)) || (action === "block" && (isDid(target) || person));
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
    "SELECT uri, subject FROM comments WHERE uri LIKE 'at://%' ORDER BY checked_at LIMIT ?",
  )
    .bind(RECHECK_BATCH)
    .all<{ uri: string; subject: string }>();
  for (const { uri, subject } of results) {
    try {
      await ingest(env, parseAtUri(uri)!, subject);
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

const readJson = async (request: Request): Promise<any> => {
  const body = await request.json().catch(() => null);
  return body && typeof body === "object" ? body : {};
};

async function readBody(request: Request): Promise<{ at: AtUri; page?: unknown }> {
  const body = (await request.json().catch(() => null)) as { uri?: unknown; page?: unknown } | null;
  const at = parseAtUri(body?.uri);
  if (!at) throw new Refused("Expected a record address.");
  return { at, page: body?.page };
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

  if (request.method === "GET" && url.pathname.startsWith("/avatar/")) return avatar(env, ctx, url);
  if (request.method === "GET" && url.pathname.startsWith("/c/")) {
    const subject = await env.DB.prepare("SELECT subject FROM comments WHERE uri = ?")
      .bind(env.ORIGIN + url.pathname)
      .first<string>("subject");
    return subject ? Response.redirect(`${subject}#comments`, 302) : json({ error: "Not found" }, 404);
  }
  if (/^\/(email\/|link(\/|$)|owner$)/.test(url.pathname)) {
    if (!(await allowed())) throw new Refused("Too many requests, try again shortly.", 429);
  }
  switch (route) {
    case "GET /comments": {
      const subject = ownPage(env, url.searchParams.get("subject"));
      if (!subject) throw new Refused("Comments are not enabled for that address.");
      const thread = url.searchParams.get("thread");
      // An unreachable site should not stop people reading the comments that are already here.
      const page = await threadPage(env, thread, subject).catch((error) => {
        console.warn("page", subject, error);
        return null;
      });
      const open = page === subject;
      const { results } = await env.DB.prepare(
        `SELECT ${FIELDS}, ${OURS}, ${STATUS} AS status FROM comments c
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
          if (!open || !(await allowed())) return;
          // One or the other, to stay within the request limit. The next visit does the rest.
          if (await recordPages(env)) return;
          await syncPage(env, thread!, subject).catch((error) => console.warn("sync", subject, error));
          await syncPosts(env, subject);
        })().catch((error) => console.warn("bluesky", subject, error)),
      );
      return json({
        ...settings,
        open,
        comments: results
          .filter((c) => c.status === "shown")
          .map(({ status, ...comment }) => withQuote(comment)),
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
      const { at, page } = await readBody(request);
      const status = await ingest(env, at, page);
      if (status === "shown") ctx.waitUntil(recordPages(env));
      return json({ status });
    }

    // For people without an atproto account. See people.ts.
    case "GET /email/nonce":
      return json({ nonce: await newNonce(env) });
    case "POST /email/comment": {
      const body = await readJson(request);
      // A field that people can't see. Only a robot fills it in, and it may think it succeeded.
      if (body.website) return json({ status: "pending" });
      const { status, uri, subject, name, text, answer } = await postAsGuest(env, request, body);
      if (status === "shown") ctx.waitUntil(recordPages(env));
      else if (status === "pending") ctx.waitUntil(notify(env, name, subject, text));
      return json({ uri, ...answer });
    }
    case "GET /email/start":
      return startCheck(env, url.searchParams);
    case "GET /email/callback":
      return finishCheck(env, url.searchParams);
    case "POST /email/link":
      return json(await emailInstead(env, await readJson(request)));
    case "POST /email/confirm":
      return json(await confirmEmail(env, await readJson(request)));
    case "POST /email/claim":
      await claim(env, request, await readJson(request));
      ctx.waitUntil(recordPages(env));
      return json({ ok: true });
    case "POST /email/signup":
      return json(await signUp(env, request, await readJson(request)));
    case "POST /email/about":
      return json(await aboutLink(env, await readJson(request)));
    case "POST /email/refuse":
      await refuse(env, await readJson(request));
      return json({ ok: true });
    case "POST /email/delete":
      await deleteOwn(env, request, await readJson(request));
      return json({ ok: true });
    case "POST /email/signout":
      await signOut(env, request);
      return json({ ok: true });

    // One person with an account and an email address. See links.ts.
    case "GET /.well-known/did.json":
      return json(didDocument(env.ORIGIN));
    case "GET /link":
      return json({ link: await linkOf(env, request) });
    case "POST /link":
      await saveLink(env, request, await readJson(request));
      return json({ ok: true });
    case "POST /link/find":
      return json(await findLink(env, await readJson(request)));
    case "POST /link/delete":
      await deleteLink(env, request);
      return json({ ok: true });
    case "POST /owner":
      await unlock(env, await readJson(request));
      return json({ ok: true });

    // Comments from atproto accounts are public anyway. The others are for the owner only.
    case "GET /queue": {
      const everything = await isOwner(env, request);
      const visible = everything ? "1" : "c.uri LIKE 'at://%'";
      const pending = await env.DB.prepare(
        `SELECT ${FIELDS}, ${OURS} FROM ${EVERYTHING} c WHERE ${STATUS} = 'pending' AND ${visible}
         ORDER BY c.created_at DESC LIMIT 100`,
      )
        .bind(env.OWNER_DID)
        .all<Comment>();
      const decisions = await env.DB.prepare(
        `SELECT d.uri, d.action, d.target, MAX(c.handle) AS handle, MAX(c.name) AS name, MAX(c.text) AS text
         FROM decisions d LEFT JOIN ${EVERYTHING} c ON c.uri = d.target OR c.did = d.target
         WHERE ${everything ? "1" : "d.target NOT LIKE 'http%'"}
         GROUP BY d.uri ORDER BY d.uri DESC LIMIT 200`,
      ).all();
      return json({
        ...settings,
        everything,
        connected: await isConnected(env),
        pending: pending.results.map(withQuote),
        decisions: decisions.results,
      });
    }

    case "POST /decisions": {
      if (!(await allowed())) throw new Refused("Too many requests, try again shortly.", 429);
      await ingestDecision(env, (await readBody(request)).at);
      ctx.waitUntil(recordPages(env));
      return json({ ok: true });
    }

    // Permission to write documents for the pages that ask for one. See connect.ts.
    case "GET /oauth/client-metadata.json":
      return json(await clientMetadata(env, url.origin));
    case "GET /connect":
      if (!(await allowed())) throw new Refused("Too many requests, try again shortly.", 429);
      return startConnecting(env, url.origin);
    case "GET /oauth/callback":
      await finishConnecting(env, request);
      ctx.waitUntil(recordPages(env));
      return Response.redirect(env.MODERATION_URL, 303);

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
        await forgetOld(env).catch((error) => console.warn("forget", error));
        await keepAlive(env).catch((error) => console.warn("session", error));
        if (!(await recordPages(env))) await recheckPages(env);
      })(),
    );
  },
} satisfies ExportedHandler<Env>;
