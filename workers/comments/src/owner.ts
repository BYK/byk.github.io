/**
 * Comments from people without an atproto account aren't public until they are approved, so the
 * owner has to show who they are to read them. Their account's server does that. See vouch.ts.
 */
import { Refused, type Env } from "./common";
import { bearer, issue, look } from "./tokens";
import { checkVouch } from "./vouch";

export async function unlock(env: Env, body: any) {
  const { did } = await checkVouch(env, body.token);
  if (did !== env.OWNER_DID) throw new Refused("Only the site owner can do that.", 403);
  return { key: await issue(env, "owner") };
}

export const isOwner = async (env: Env, request: Request) =>
  (await look(env, "owner", bearer(request))) !== null;
