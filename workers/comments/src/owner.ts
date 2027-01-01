/**
 * Comments from people without an atproto account aren't public until they are approved, so the
 * owner has to show who they are to read them. Only the owner can write to their own account. So
 * their browser makes up a secret and puts its hash in a record there, and whoever knows
 * the secret is the owner. The browser deletes the record afterwards.
 */
import { getRecord, parseAtUri, resolveIdentity } from "./atproto";
import { Refused, type Env } from "./common";
import { sha256 } from "./jwt";
import { bearer, issue, look } from "./tokens";

const MAX_AGE = 10 * 60_000;

export async function unlock(env: Env, body: any) {
  const at = parseAtUri(body.uri);
  const secret = typeof body.secret === "string" && body.secret.length >= 40 ? body.secret : null;
  if (!at || !secret || at.did !== env.OWNER_DID || at.collection !== env.DECISIONS) {
    throw new Refused("Only the site owner can do that.", 403);
  }
  const { pds } = await resolveIdentity(at.did);
  const record = await getRecord(pds, at);
  const age = Date.now() - Date.parse(String(record.createdAt));
  if (record.action !== "session" || record.target !== `sha256:${await sha256(secret)}` || !(Math.abs(age) < MAX_AGE)) {
    throw new Refused("Only the site owner can do that.", 403);
  }
  await issue(env, "owner", "", secret);
}

export const isOwner = async (env: Env, request: Request) =>
  (await look(env, "owner", bearer(request))) !== null;
