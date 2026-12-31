/**
 * Pictures of the people who comment. They pass through here, so that reading a page doesn't tell
 * anyone else about it.
 */
import { Gone, getRecord, isDid, parseAtUri, read, resolveIdentity } from "./atproto";
import type { Env } from "./common";
import { digest } from "./jwt";
import { emailOf } from "./people";

const MAX_IMAGE = 1024 * 1024;
const IMAGE = /^image\/(png|jpeg|webp|gif|avif)$/;
const CID = /^[a-zA-Z0-9]{10,100}$/;

async function image(url: string): Promise<Blob | null> {
  const res = await read(url, {}, MAX_IMAGE).catch(() => null);
  return res?.ok && IMAGE.test(res.body.type) ? res.body : null;
}

async function findAvatar(env: Env, did: string): Promise<Blob | null> {
  if (!isDid(did)) {
    const email = env.GRAVATAR_URL ? await emailOf(env, did) : null;
    if (!email) return null;
    const hash = [...new Uint8Array(await digest(email))].map((b) => b.toString(16).padStart(2, "0")).join("");
    return image(`${env.GRAVATAR_URL}/${hash}?s=96&d=404`);
  }
  try {
    const { pds } = await resolveIdentity(did);
    const at = parseAtUri(`at://${did}/app.bsky.actor.profile/self`)!;
    const { avatar } = (await getRecord(pds, at)) as any;
    const cid = avatar?.ref?.$link;
    if (typeof cid !== "string" || !CID.test(cid)) return null;
    // Bluesky's copy is small. The original, from the person's own server, may not be.
    const small = env.AVATARS_URL ? await image(`${env.AVATARS_URL}/${did}/${cid}@jpeg`) : null;
    return small ?? (await image(`${pds}/xrpc/com.atproto.sync.getBlob?${new URLSearchParams({ did, cid })}`));
  } catch (error) {
    if (error instanceof Gone) return null;
    throw error;
  }
}

/** The picture of somebody who has commented here, or a 404 that is also worth remembering. */
export async function avatar(env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  const did = decodeURIComponent(url.pathname.slice("/avatar/".length));
  const key = `${url.origin}/avatar/${encodeURIComponent(did)}`;
  const saved = await caches.default.match(key);
  if (saved) return saved;
  const known = await env.DB.prepare(
    "SELECT 1 FROM comments WHERE did = ?1 UNION ALL SELECT 1 FROM posts WHERE did = ?1 LIMIT 1",
  )
    .bind(did)
    .first();
  if (!known) return new Response(null, { status: 404 });

  let picture: Blob | null = null;
  let maxAge = 86400;
  try {
    picture = await findAvatar(env, did);
  } catch (error) {
    console.warn("avatar", did, error);
    maxAge = 300;
  }
  const response = new Response(picture, {
    status: picture ? 200 : 404,
    headers: {
      ...(picture && { "content-type": picture.type }),
      "cache-control": `public, max-age=${maxAge}`,
      "content-security-policy": "default-src 'none'",
      "x-content-type-options": "nosniff",
    },
  });
  ctx.waitUntil(caches.default.put(key, response.clone()));
  return response;
}
