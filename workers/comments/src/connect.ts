/**
 * Lets this Worker write standard.site documents to the site owner's account, and nothing else.
 * The owner approves it once, in their browser. This is atproto's OAuth for servers:
 * https://atproto.com/specs/oauth
 */
import { getJson, resolveIdentity } from "./atproto";
import { DOCUMENT, Refused, type Env } from "./common";

const SCOPE = `atproto repo:${DOCUMENT} blob:image/*`;
const FLOW_MINUTES = 10;
/** Unused sessions end after a while, so use it now and then. */
const KEEP_ALIVE = 7 * 24 * 60 * 60_000;
const COOKIE = "__Host-connect";

interface Server {
  issuer: string;
  token: string;
}
interface Flow extends Server {
  clientId: string;
  redirect: string;
  pds: string;
  verifier: string;
  dpop: JsonWebKey;
  at: number;
}
interface Session extends Server {
  clientId: string;
  pds: string;
  dpop: JsonWebKey;
  access: string;
  refresh: string;
  expiresAt: number;
  refreshedAt: number;
}

// ---- Keys and signatures ---------------------------------------------------------------

const ALGORITHM = { name: "ECDSA", namedCurve: "P-256" };
const bytes = (text: string) => new TextEncoder().encode(text);
const base64url = (data: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(data as ArrayBuffer)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)));
const sha256 = async (text: string) =>
  base64url(await crypto.subtle.digest("SHA-256", bytes(text)));

async function newKey(): Promise<JsonWebKey> {
  const pair = (await crypto.subtle.generateKey(ALGORITHM, true, ["sign"])) as CryptoKeyPair;
  return (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
}

const publicPart = ({ kty, crv, x, y }: JsonWebKey) => ({ kty, crv, x, y });

async function sign(key: JsonWebKey, header: object, claims: object) {
  const part = (value: object) => base64url(bytes(JSON.stringify(value)));
  const body = `${part({ alg: "ES256", ...header })}.${part(claims)}`;
  const signer = await crypto.subtle.importKey("jwk", key, ALGORITHM, false, ["sign"]);
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signer, bytes(body));
  return `${body}.${base64url(signature)}`;
}

// ---- Storage ---------------------------------------------------------------------------

async function read<T>(env: Env, key: string): Promise<T | null> {
  const value = await env.DB.prepare("SELECT value FROM oauth WHERE key = ?")
    .bind(key)
    .first<string>("value");
  return value ? JSON.parse(value) : null;
}

const write = (env: Env, key: string, value: object) =>
  env.DB.prepare("INSERT OR REPLACE INTO oauth (key, value) VALUES (?, ?)")
    .bind(key, JSON.stringify(value))
    .run();

const forget = (env: Env, key: string) =>
  env.DB.prepare("DELETE FROM oauth WHERE key = ?").bind(key).run();

/** Proves that requests come from this Worker. Made on first use, so there is nothing to set up. */
async function clientKey(env: Env): Promise<JsonWebKey & { kid: string }> {
  const kept = await read<JsonWebKey & { kid: string }>(env, "key");
  if (kept) return kept;
  await env.DB.prepare("INSERT OR IGNORE INTO oauth (key, value) VALUES ('key', ?)")
    .bind(JSON.stringify({ ...(await newKey()), kid: random() }))
    .run();
  return (await read(env, "key"))!;
}

// ---- Requests --------------------------------------------------------------------------

/** Each server hands out nonces to use in the next request to it. */
const nonces = new Map<string, string>();

/** Send a request tied to `dpop`, a key only we have, so a stolen token is of no use. */
async function send(
  dpop: JsonWebKey,
  url: string,
  init: () => Promise<{ body: BodyInit; headers: Record<string, string> }>,
  token?: string,
): Promise<Response> {
  const { origin, pathname, protocol } = new URL(url);
  if (protocol !== "https:") throw new Error(`${origin}: insecure server`);
  for (let attempt = 0; ; attempt++) {
    const { body, headers } = await init();
    const proof = await sign(
      dpop,
      { typ: "dpop+jwt", jwk: publicPart(dpop) },
      {
        jti: random(),
        htm: "POST",
        htu: origin + pathname,
        iat: Math.floor(Date.now() / 1000),
        nonce: nonces.get(origin),
        ...(token && { ath: await sha256(token) }),
      },
    );
    const res = await fetch(url, {
      method: "POST",
      body,
      headers: { ...headers, dpop: proof, ...(token && { authorization: `DPoP ${token}` }) },
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    const nonce = res.headers.get("dpop-nonce");
    if (nonce) nonces.set(origin, nonce);
    if (attempt || !nonce || (res.status !== 400 && res.status !== 401)) return res;
    const wanted =
      res.headers.get("www-authenticate")?.includes("use_dpop_nonce") ||
      ((await res.clone().json().catch(() => null)) as any)?.error === "use_dpop_nonce";
    if (!wanted) return res;
  }
}

/** A request to the authorization server, signed to show which client is asking. */
function ask(env: Env, at: { clientId: string; issuer: string; dpop: JsonWebKey }, url: string, fields: Record<string, string>) {
  return send(at.dpop, url, async () => {
    const { kid, ...key } = await clientKey(env);
    const now = Math.floor(Date.now() / 1000);
    const assertion = await sign(
      key,
      { kid },
      { iss: at.clientId, sub: at.clientId, aud: at.issuer, jti: random(), iat: now, exp: now + 60 },
    );
    return {
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        ...fields,
        client_id: at.clientId,
        client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        client_assertion: assertion,
      }).toString(),
    };
  });
}

// ---- Signing in ------------------------------------------------------------------------

export async function clientMetadata(env: Env, origin: string) {
  const { kid, ...key } = await clientKey(env);
  return {
    client_id: `${origin}/oauth/client-metadata.json`,
    client_name: "Album and photo records",
    redirect_uris: [`${origin}/oauth/callback`],
    scope: SCOPE,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    application_type: "web",
    dpop_bound_access_tokens: true,
    token_endpoint_auth_method: "private_key_jwt",
    token_endpoint_auth_signing_alg: "ES256",
    jwks: { keys: [{ ...publicPart(key), kid, use: "sig", alg: "ES256" }] },
  };
}

/** Send the owner to their own account server to approve. */
export async function startConnecting(env: Env, origin: string): Promise<Response> {
  const { pds } = await resolveIdentity(env.OWNER_DID);
  const resource = await getJson(`${pds}/.well-known/oauth-protected-resource`);
  const issuer = new URL(resource.authorization_servers[0]).origin;
  const server = await getJson(`${issuer}/.well-known/oauth-authorization-server`);
  if (server.issuer !== issuer) throw new Error(`${issuer}: metadata is for another server`);

  const state = random();
  const flow: Flow = {
    issuer,
    token: server.token_endpoint,
    clientId: `${origin}/oauth/client-metadata.json`,
    redirect: `${origin}/oauth/callback`,
    pds,
    verifier: random(),
    dpop: await newKey(),
    at: Date.now(),
  };
  const res = await ask(env, flow, server.pushed_authorization_request_endpoint, {
    response_type: "code",
    code_challenge: await sha256(flow.verifier),
    code_challenge_method: "S256",
    state,
    redirect_uri: flow.redirect,
    scope: SCOPE,
    login_hint: env.OWNER_DID,
  });
  const pushed = (await res.json()) as any;
  if (!res.ok) throw new Error(`${issuer}: ${pushed.error} ${pushed.error_description ?? ""}`);

  await env.DB.prepare("DELETE FROM oauth WHERE key LIKE 'flow:%' AND json_extract(value, '$.at') < ?")
    .bind(Date.now() - FLOW_MINUTES * 60_000)
    .run();
  await write(env, `flow:${state}`, flow);
  const target = new URL(server.authorization_endpoint);
  target.searchParams.set("client_id", flow.clientId);
  target.searchParams.set("request_uri", pushed.request_uri);
  return new Response(null, {
    status: 303,
    headers: {
      location: target.href,
      // Only the browser that started can finish.
      "set-cookie": `${COOKIE}=${state}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${FLOW_MINUTES * 60}`,
    },
  });
}

/** The owner is back from approving. Anyone can get this far, so check that it is the owner. */
export async function finishConnecting(env: Env, request: Request): Promise<void> {
  const params = new URL(request.url).searchParams;
  const state = params.get("state") ?? "";
  const cookies = (request.headers.get("cookie") ?? "").split(/;\s*/);
  const flow = await read<Flow>(env, `flow:${state}`);
  if (!flow || !cookies.includes(`${COOKIE}=${state}`) || Date.now() - flow.at > FLOW_MINUTES * 60_000) {
    throw new Refused("This sign-in has expired. Start again from the comments page.");
  }
  await forget(env, `flow:${state}`);
  if (params.get("iss") !== flow.issuer) throw new Refused("The answer came from another server.");
  const code = params.get("code");
  if (!code) throw new Refused("Permission was not given.");

  const res = await ask(env, flow, flow.token, {
    grant_type: "authorization_code",
    code,
    code_verifier: flow.verifier,
    redirect_uri: flow.redirect,
  });
  const tokens = (await res.json()) as any;
  if (!res.ok) throw new Error(`${flow.issuer}: ${tokens.error} ${tokens.error_description ?? ""}`);
  const { issuer, token, clientId, pds, dpop } = flow;
  await write(env, "session", readTokens(env, tokens, { issuer, token, clientId, pds, dpop }));
}

function readTokens(
  env: Env,
  tokens: any,
  keep: Pick<Session, "issuer" | "token" | "clientId" | "pds" | "dpop">,
): Session {
  if (tokens.sub !== env.OWNER_DID) throw new Refused("Only the site owner can connect.", 403);
  if (tokens.token_type !== "DPoP" || !tokens.refresh_token) throw new Error("unusable token");
  return {
    ...keep,
    access: tokens.access_token,
    refresh: tokens.refresh_token,
    expiresAt: Date.now() + (tokens.expires_in ?? 60) * 1000,
    refreshedAt: Date.now(),
  };
}

// ---- Using it --------------------------------------------------------------------------

export const isConnected = async (env: Env) => (await read(env, "session")) !== null;

const isFresh = (session: Session, maxAge = Infinity) =>
  session.expiresAt - Date.now() > 60_000 && Date.now() - session.refreshedAt < maxAge;

/** A session that works right now, or null if the owner has to connect first. */
async function openSession(env: Env): Promise<Session | null> {
  const session = await read<Session>(env, "session");
  if (!session || isFresh(session)) return session;
  // A refresh token works once, and using it twice ends the session, so only one may try.
  const claim = await env.DB.prepare(
    "UPDATE oauth SET locked_until = ?1 WHERE key = 'session' AND locked_until < ?2",
  )
    .bind(Date.now() + 30_000, Date.now())
    .run();
  if (!claim.meta.changes) throw new Error("the session is being refreshed");
  const latest = (await read<Session>(env, "session"))!;
  if (latest.refresh !== session.refresh) {
    await write(env, "session", latest); // unlocks
    return latest;
  }

  const res = await ask(env, session, session.token, {
    grant_type: "refresh_token",
    refresh_token: session.refresh,
  });
  const tokens = (await res.json()) as any;
  if (res.status === 400 && tokens.error === "invalid_grant") {
    console.warn("the owner's session has ended", tokens.error_description);
    await forget(env, "session");
    return null;
  }
  if (!res.ok) throw new Error(`${session.issuer}: ${tokens.error}`);
  const next = readTokens(env, tokens, session);
  await write(env, "session", next); // unlocks
  return next;
}

export async function keepAlive(env: Env) {
  const session = await read<Session>(env, "session");
  if (session && !isFresh(session, KEEP_ALIVE)) await openSession(env);
}

/** Call the owner's account server as the owner. */
async function call(env: Env, method: string, body: BodyInit, type: string) {
  const session = await openSession(env);
  if (!session) throw new Error("not connected to the owner's account");
  const res = await send(
    session.dpop,
    `${session.pds}/xrpc/com.atproto.repo.${method}`,
    async () => ({ body, headers: { "content-type": type } }),
    session.access,
  );
  const result = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) throw new Error(`${method}: ${result.error ?? res.status} ${result.message ?? ""}`);
  return result;
}

const asJson = (env: Env, method: string, rkey: string, extra: object = {}) =>
  call(
    env,
    method,
    JSON.stringify({ repo: env.OWNER_DID, collection: DOCUMENT, rkey, ...extra }),
    "application/json",
  );

export const putDocument = (env: Env, rkey: string, record: object) =>
  // Account servers don't know standard.site's record types, so they can't validate them.
  asJson(env, "putRecord", rkey, { record, validate: false });

export const deleteDocument = (env: Env, rkey: string) => asJson(env, "deleteRecord", rkey);

export const uploadImage = async (env: Env, image: ArrayBuffer, type: string) =>
  (await call(env, "uploadBlob", image, type)).blob;
