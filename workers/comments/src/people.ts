/**
 * People who comment with an email address instead of an atproto account. Their comments live
 * only in this database.
 *
 * An address that nobody has confirmed gets a person of its own, so approving its owner never
 * lets others post under that address. When the owner confirms it, they say which of the comments
 * are theirs, and only those move to them. Addresses are never shown to anyone.
 */
import { Refused, STATUS, guestComment, guestPerson, type Env } from "./common";
import { checkProof, readEmail } from "./evp";
import { random } from "./jwt";
import { readQuote } from "./margin";
import { threadPage } from "./pages";
import { methodFor } from "./providers";
import { bearer, issue, look, use } from "./tokens";

const DAY = 24 * 60 * 60_000;
export const MAX_TEXT = 3000;
export const MAX_PENDING_PER_PERSON = 5;
const MAX_NAME = 60;
/** Comments with unconfirmed addresses that may wait at once, whoever they are from. */
const MAX_UNCONFIRMED = 100;
/** The same mail quota also serves other things, and strangers choose who we write to. */
const MAX_EMAILS_PER_DAY = 50;
const FORGET_AFTER = 90 * DAY;
const EXPIRED = "This link has expired. Comment or sign up again to get a new one.";

interface Person {
  id: string;
  email: string;
  confirmed: 0 | 1;
  muted: 0 | 1;
}

async function personFor(env: Env, email: string, confirmed: 0 | 1): Promise<Person> {
  await env.DB.prepare(
    "INSERT OR IGNORE INTO people (id, email, confirmed, created_at) VALUES (?, ?, ?, ?)",
  )
    .bind(guestPerson(env, random(), Boolean(confirmed)), email, confirmed, Date.now())
    .run();
  return (await env.DB.prepare("SELECT * FROM people WHERE email = ? AND confirmed = ?")
    .bind(email, confirmed)
    .first<Person>())!;
}

export const personById = (env: Env, id: string | null) =>
  id === null ? null : env.DB.prepare("SELECT * FROM people WHERE id = ?").bind(id).first<Person>();

/** Who is asking, if they confirmed their address in this browser before. */
async function signedIn(env: Env, request: Request): Promise<Person | null> {
  return personById(env, await look(env, "session", bearer(request)));
}
export async function mustBeSignedIn(env: Env, request: Request) {
  const person = await signedIn(env, request);
  if (!person) throw new Refused("Please confirm your email address again.", 401);
  return person;
}

export const startSession = async (env: Env, { id, email }: Person) => ({
  token: await issue(env, "session", id),
  person: id,
  email,
});

async function loops(env: Env, path: string, init: RequestInit = {}): Promise<any> {
  const res = await fetch(`https://app.loops.so/api/v1/${path}`, {
    ...init,
    headers: { authorization: `Bearer ${env.LOOPS_API_KEY}`, "content-type": "application/json" },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Loops: HTTP ${res.status} ${await res.text()}`);
  return res.json();
}

/**
 * Email a link that confirms the address. True if one is on its way, or was sent in the last day.
 * `again` sends another even then.
 */
async function sendLink(env: Env, person: Person, template: string | undefined, variables = {}, again = false) {
  if (!env.LOOPS_API_KEY || !template || person.muted) return false;
  const since = Date.now() - DAY;
  const { sent } = (await env.DB.prepare("SELECT COUNT(*) AS sent FROM people WHERE emailed_at > ?")
    .bind(since)
    .first<{ sent: number }>())!;
  if (sent >= MAX_EMAILS_PER_DAY) return false;
  const turn = await env.DB.prepare("UPDATE people SET emailed_at = ?1 WHERE id = ?2 AND emailed_at <= ?3")
    .bind(Date.now(), person.id, again ? Date.now() : since)
    .run();
  if (!turn.meta.changes) return true;
  const token = await issue(env, "link", person.id);
  // Nothing that a stranger wrote goes in, or this would be a way to send people messages.
  const dataVariables = { ...variables, link: `${env.MODERATION_URL}#email-link=${token}` };
  try {
    await loops(env, "transactional", {
      method: "POST",
      body: JSON.stringify({ email: person.email, transactionalId: template, addToAudience: false, dataVariables }),
    });
    return true;
  } catch (error) {
    console.error("email", error);
    await env.DB.prepare("UPDATE people SET emailed_at = 0 WHERE id = ?").bind(person.id).run();
    return false;
  }
}

const sendCommentLink = (env: Env, person: Person, page: string) =>
  sendLink(env, person, env.LOOPS_TEMPLATE, { page });

interface Posted {
  status: string;
  uri: string;
  subject: string;
  name: string;
  text: string;
  answer: object;
}

export async function postAsGuest(env: Env, request: Request, body: any): Promise<Posted> {
  const subject = await threadPage(env, body.thread, body.page);
  if (!subject) throw new Refused("This page isn't open for comments.");
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (!text || text.length > MAX_TEXT) throw new Refused(`Comments must be between 1 and ${MAX_TEXT} characters.`);
  // No control characters, or ones that change the direction of what comes after.
  const name = String(body.name ?? "").replace(/[\p{C}\s]+/gu, " ").trim();
  if (!name || name.length > MAX_NAME) throw new Refused(`Please enter a name of up to ${MAX_NAME} characters.`);

  let person = await signedIn(env, request);
  let session: Awaited<ReturnType<typeof startSession>> | null = null;
  if (!person) {
    const email = readEmail(body.email);
    if (!email) throw new Refused("Please enter your email address.");
    const proven = body.proof ? await checkProof(env, body.proof, body.nonce) : null;
    person = await personFor(env, email, proven === email ? 1 : 0);
    if (person.confirmed) session = await startSession(env, person);
    if (person.muted) throw new Refused("The owner of that address asked us not to use it.", 403);
  }

  const parent =
    typeof body.replyTo === "string"
      ? await env.DB.prepare("SELECT uri FROM comments WHERE uri = ? AND subject = ?")
          .bind(body.replyTo, subject)
          .first<string>("uri")
      : null;
  const { mine, unconfirmed } = (await env.DB.prepare(
    `SELECT COUNT(CASE WHEN c.did = ?2 THEN 1 END) AS mine,
       COUNT(CASE WHEN c.did LIKE ?3 || '%' THEN 1 END) AS unconfirmed
     FROM comments c WHERE ${STATUS} = 'pending'`,
  )
    .bind(env.OWNER_DID, person.id, guestPerson(env, "", false))
    .first<{ mine: number; unconfirmed: number }>())!;
  if (mine >= MAX_PENDING_PER_PERSON) {
    throw new Refused("You already have several comments waiting for approval.", 429);
  }
  if (!person.confirmed && unconfirmed >= MAX_UNCONFIRMED) {
    throw new Refused("Too many comments are waiting for approval. Please try again another day.", 429);
  }

  const uri = guestComment(env, random());
  const quote = readQuote(body.target, subject);
  await env.DB.prepare(
    `INSERT INTO comments (uri, did, handle, name, subject, parent, text, created_at, checked_at, quote)
     VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      uri, person.id, name, subject, parent, text, new Date().toISOString(), Date.now(),
      quote && JSON.stringify(quote),
    )
    .run();
  const status = (await env.DB.prepare(`SELECT ${STATUS} AS status FROM comments c WHERE c.uri = ?2`)
    .bind(env.OWNER_DID, uri)
    .first<string>("status"))!;

  const confirm = person.confirmed ? null : await methodFor(env, person.email);
  return {
    status, uri, subject, name, text,
    answer: {
      status,
      ...(session && { session }),
      ...(!person.confirmed && {
        confirm,
        receipt: await issue(env, "receipt", uri),
        emailed: confirm === "email" && (await sendCommentLink(env, person, subject)),
      }),
    },
  };
}

/** Where we keep that an unconfirmed address was used to sign up for emails about new posts. */
const wish = (person: Person) => `sign-up:${person.id}`;

export async function isSubscribed(env: Env, email: string): Promise<boolean> {
  if (!env.LOOPS_API_KEY) return false;
  const [contact] = await loops(env, `contacts/find?${new URLSearchParams({ email })}`);
  return contact?.subscribed === true && !["pending", "rejected"].includes(contact.optInStatus);
}

/** Add a confirmed address to the list. False if Loops wants to confirm it as well. */
async function subscribe(env: Env, email: string, source: string): Promise<boolean> {
  if (!env.LOOPS_API_KEY) return false;
  await loops(env, "contacts/update", { method: "PUT", body: JSON.stringify({ email, subscribed: true, source }) });
  // An earlier sign-up from Loops's own form may still be waiting for its link.
  return isSubscribed(env, email);
}

/**
 * Sign up for emails about new posts. A confirmed address is added at once, and any other gets a link
 * that also confirms its comments. If neither is possible, the page falls back to Loops's own form.
 */
export async function signUp(env: Env, request: Request, body: any) {
  const email = readEmail(body.email);
  if (!email) throw new Refused("Please enter your email address.");
  const source = typeof body.source === "string" && body.source ? body.source.slice(0, 200) : "comments";
  if ((await signedIn(env, request))?.email === email) {
    return { subscribed: await subscribe(env, email, source), emailed: false };
  }
  const person = await personFor(env, email, 0);
  if (person.muted) throw new Refused("The owner of that address asked us not to use it.", 403);
  const asked = (await look(env, "wish", wish(person))) !== null;
  await issue(env, "wish", source, wish(person));
  // They may have had a link for a comment today, but this is for something else.
  const emailed = await sendLink(env, person, env.LOOPS_SIGNUP_TEMPLATE, {}, !asked);
  if (!emailed) await use(env, "wish", wish(person));
  return { subscribed: false, emailed };
}

/** What a link from an email is for, so that the page can ask the right question. */
export async function aboutLink(env: Env, body: any) {
  const person = await personById(env, await look(env, "link", body.link));
  if (!person) throw new Refused(EXPIRED);
  const comment = await env.DB.prepare("SELECT 1 FROM comments WHERE did = ? LIMIT 1").bind(person.id).first();
  return { comments: comment !== null, signUp: (await look(env, "wish", wish(person))) !== null };
}

/** For people who would rather have an email than sign in to their provider. */
export async function emailInstead(env: Env, body: any) {
  const comment = await env.DB.prepare("SELECT did, subject FROM comments WHERE uri = ?")
    .bind(await look(env, "receipt", body.receipt))
    .first<{ did: string; subject: string }>();
  const person = comment && (await personById(env, comment.did));
  return { emailed: Boolean(person && !person.confirmed && (await sendCommentLink(env, person, comment.subject))) };
}

/**
 * Someone has confirmed their address, with a proof or the link from an email. They get a session
 * and the comments they posted from this browser. Any others that used the address are listed.
 * With `signUp` they also said yes to emails about new posts, if somebody had asked for those.
 */
export async function confirmEmail(env: Env, body: any) {
  const email = body.link
    ? ((await personById(env, await use(env, "link", body.link)))?.email ?? null)
    : await checkProof(env, body.proof, body.nonce);
  if (!email) throw new Refused(EXPIRED);
  const [person, stranger] = [await personFor(env, email, 1), await personFor(env, email, 0)];
  // Confirming it shows that they want it to work again.
  await env.DB.prepare("UPDATE people SET muted = 0 WHERE email = ?").bind(email).run();
  for (const receipt of (Array.isArray(body.receipts) ? body.receipts : []).slice(0, 20)) {
    const uri = await use(env, "receipt", receipt);
    if (uri) await move(env, stranger, person, uri);
  }
  const { results } = await env.DB.prepare(
    "SELECT uri, name, subject, text, created_at FROM comments WHERE did = ? ORDER BY created_at",
  )
    .bind(stranger.id)
    .all();
  let subscribed: boolean | undefined;
  if (body.link) {
    const source = await use(env, "wish", wish(stranger));
    if (body.signUp === true && source !== null) {
      subscribed = await subscribe(env, email, source).catch((error) => {
        console.error("sign-up", error);
        return false;
      });
    }
  }
  return { session: await startSession(env, person), others: results, subscribed };
}

const move = (env: Env, from: Person, to: Person, uri: string) =>
  env.DB.prepare("UPDATE comments SET did = ? WHERE uri = ? AND did = ?").bind(to.id, uri, from.id).run();
const remove = (env: Env, person: Person, uri: string) =>
  env.DB.prepare("DELETE FROM comments WHERE uri = ? AND did = ?").bind(uri, person.id).run();

/** Which of the comments that used their address are really theirs. The rest are deleted. */
export async function claim(env: Env, request: Request, body: any) {
  const person = await mustBeSignedIn(env, request);
  const stranger = await personFor(env, person.email, 0);
  const uris = (list: unknown) =>
    (Array.isArray(list) ? list : []).filter((uri) => typeof uri === "string").slice(0, 100) as string[];
  for (const uri of uris(body.mine)) await move(env, stranger, person, uri);
  for (const uri of uris(body.notMine)) await remove(env, stranger, uri);
}

/** "This wasn't me", from an email. */
export async function refuse(env: Env, body: any) {
  const person = await personById(env, await use(env, "link", body.link));
  if (!person) throw new Refused(EXPIRED);
  await use(env, "wish", wish(person));
  await env.DB.batch([
    env.DB.prepare("DELETE FROM comments WHERE did = ?").bind(person.id),
    env.DB.prepare("UPDATE people SET muted = 1 WHERE id = ?").bind(person.id),
  ]);
}

export async function deleteOwn(env: Env, request: Request, body: any) {
  await remove(env, await mustBeSignedIn(env, request), String(body.uri));
}

export const signOut = (env: Env, request: Request) => use(env, "session", bearer(request));

export const emailOf = (env: Env, id: string) =>
  env.DB.prepare("SELECT email FROM people WHERE id = ? AND confirmed = 1").bind(id).first<string>("email");

/** Keep nothing about people for longer than it is of use. */
export async function forgetOld(env: Env) {
  const now = Date.now();
  await env.DB.prepare("DELETE FROM tokens WHERE expires_at < ?").bind(now).run();
  await env.DB.prepare(
    `DELETE FROM comments WHERE uri IN (SELECT c.uri FROM comments c
       WHERE c.did LIKE ?2 || '%' AND c.checked_at < ?3 AND ${STATUS} != 'shown')`,
  )
    .bind(env.OWNER_DID, guestPerson(env, "", false), now - FORGET_AFTER)
    .run();
  await env.DB.prepare(
    `DELETE FROM people WHERE muted = 0 AND created_at < ?1 AND emailed_at < ?1
       AND id NOT IN (SELECT did FROM comments) AND id NOT IN (SELECT data FROM tokens)
       AND id NOT IN (SELECT person FROM links)`,
  )
    .bind(now - DAY)
    .run();
}
