/**
 * Comments from people without an atproto account aren't public until they are approved, so the
 * owner has to show who they are to read them. Only the owner can write to their own account. So
 * their browser makes up a secret and puts its hash in a record there, and whoever knows
 * the secret is the owner. The browser deletes the record afterwards.
 */
import { getRecord, parseAtUri, resolveIdentity, type AtUri } from "./atproto";
import { Refused, type Env } from "./common";
import { sha256 } from "./jwt";
import { bearer, issue, look } from "./tokens";

const MAX_AGE = 10 * 60_000;

/** Whether the record has the hash of this secret, and was written just now. */
export async function hasSecret(at: AtUri, secret: unknown, before = ""): Promise<boolean> {
  if (typeof secret !== "string" || secret.length < 40) return false;
  const { pds } = await resolveIdentity(at.did);
  const record = await getRecord(pds, at);
  const age = Date.now() - Date.parse(String(record.createdAt));
  return (
    record.action === "session" &&
    record.target === `sha256:${await sha256(before + secret)}` &&
    Math.abs(age) < MAX_AGE
  );
}

export async function unlock(env: Env, body: any) {
  const at = parseAtUri(body.uri);
  if (at?.did !== env.OWNER_DID || at.collection !== env.DECISIONS || !(await hasSecret(at, body.secret))) {
    throw new Refused("Only the site owner can do that.", 403);
  }
  await issue(env, "owner", "", body.secret);
}

export const isOwner = async (env: Env, request: Request) =>
  (await look(env, "owner", bearer(request))) !== null;
