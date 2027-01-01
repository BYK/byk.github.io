/**
 * People who use both an atproto account and an email address. Once they have shown that both are
 * theirs, we remember it, so that either one is enough to recognise them in another browser. An account
 * server can claim any address, so what it says about one is never enough.
 */
import type { Env } from "./common";
import { isSubscribed, mustBeSignedIn, personById, startSession } from "./people";
import { checkVouch } from "./vouch";

/** Each account has one address, and the other way round. The last one they chose counts. */
export async function saveLink(env: Env, request: Request, body: any) {
  const person = await mustBeSignedIn(env, request);
  const { did, handle } = await checkVouch(env, body.token);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM links WHERE did = ? OR person = ?").bind(did, person.id),
    env.DB.prepare("INSERT INTO links (did, person, handle, created_at) VALUES (?, ?, ?, ?)").bind(
      did, person.id, handle, Date.now(),
    ),
  ]);
}

/** Sign in with the email address that belongs to an account, if there is one. */
export async function findLink(env: Env, body: any) {
  const { did } = await checkVouch(env, body.token);
  const person = await personById(
    env,
    await env.DB.prepare("SELECT person FROM links WHERE did = ?").bind(did).first<string>("person"),
  );
  if (!person) return { session: null, subscribed: false };
  return {
    session: await startSession(env, person),
    subscribed: await isSubscribed(env, person.email).catch((error) => {
      console.error("sign-up", error);
      return false;
    }),
  };
}

/** The account that belongs to the email address of whoever is asking. */
export async function linkOf(env: Env, request: Request) {
  const { id } = await mustBeSignedIn(env, request);
  return env.DB.prepare("SELECT did, handle FROM links WHERE person = ?").bind(id).first();
}

export async function deleteLink(env: Env, request: Request) {
  const { id } = await mustBeSignedIn(env, request);
  await env.DB.prepare("DELETE FROM links WHERE person = ?").bind(id).run();
}
