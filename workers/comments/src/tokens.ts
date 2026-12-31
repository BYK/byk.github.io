/** Secrets we hand out. Only their hashes are kept, so a copy of the database opens nothing. */
import type { Env } from "./common";
import { random, sha256 } from "./jwt";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** What each kind is for, and how long it lasts. */
const LIFETIME = {
  nonce: 60 * MINUTE, // makes a proof of an email address good for one use
  flow: 10 * MINUTE, // a visit to an email provider
  link: 7 * DAY, // in an email
  wish: 7 * DAY, // that an unconfirmed address was used to sign up for emails. Not a secret.
  receipt: 30 * DAY, // for whoever posted a comment with an unconfirmed address
  session: 180 * DAY, // for somebody whose address is confirmed
  owner: 30 * DAY, // lets the site owner see comments that aren't public
};
type Kind = keyof typeof LIFETIME;

export async function issue(env: Env, kind: Kind, data = "", token = random()): Promise<string> {
  await env.DB.prepare("INSERT OR REPLACE INTO tokens (hash, kind, data, expires_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256(token), kind, data, Date.now() + LIFETIME[kind])
    .run();
  return token;
}

export async function look(env: Env, kind: Kind, token: unknown): Promise<string | null> {
  if (typeof token !== "string" || !token) return null;
  return env.DB.prepare("SELECT data FROM tokens WHERE hash = ? AND kind = ? AND expires_at > ?")
    .bind(await sha256(token), kind, Date.now())
    .first<string>("data");
}

/** Like `look`, but works only once. */
export async function use(env: Env, kind: Kind, token: unknown): Promise<string | null> {
  if (typeof token !== "string" || !token) return null;
  return env.DB.prepare("DELETE FROM tokens WHERE hash = ? AND kind = ? AND expires_at > ? RETURNING data")
    .bind(await sha256(token), kind, Date.now())
    .first<string>("data");
}

export const bearer = (request: Request) =>
  request.headers.get("authorization")?.match(/^Bearer (\S+)$/)?.[1] ?? null;
