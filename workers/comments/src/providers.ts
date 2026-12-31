/**
 * Checking an address by signing in to its email provider, for browsers that can't do it alone.
 * The domain or its mail servers tell us which provider to try, and nothing more than that. What
 * counts is `owns`: whether that provider can speak for this exact address.
 */
import { Refused, type Env } from "./common";
import { domainOf, lookup, readEmail, vouch } from "./evp";
import { decode, OURS, publicPart, random, readKey, sha256 } from "./jwt";
import { issue, use } from "./tokens";

type Method = "google" | "microsoft" | "email";

interface Provider {
  domains: RegExp;
  mailServers: RegExp;
  authorize: string;
  token: string;
  client: (env: Env) => { id?: string; secret?: string };
  issuer: (claims: any) => string;
  owns: (claims: any, email: string) => boolean;
}

/** Personal Microsoft accounts all belong to this tenant. */
const PERSONAL = "9188040d-6c67-4c5b-b112-36a304b66dad";
const MICROSOFT_DOMAINS = /^((outlook|hotmail|live)\.[a-z]{2,3}(\.[a-z]{2})?|msn\.com|passport\.com)$/;

const PROVIDERS: Record<Exclude<Method, "email">, Provider> = {
  google: {
    domains: /^(gmail|googlemail)\.com$/,
    mailServers: /\.(google|googlemail)\.com\.?$/,
    authorize: "https://accounts.google.com/o/oauth2/v2/auth",
    token: "https://oauth2.googleapis.com/token",
    client: (env) => ({ id: env.GOOGLE_CLIENT_ID, secret: env.GOOGLE_CLIENT_SECRET }),
    issuer: () => "https://accounts.google.com",
    // Google accounts can use any address, but Google only speaks for those it hosts:
    // https://developers.google.com/identity/gsi/web/guides/verify-google-id-token
    owns: (claims, email) =>
      claims.email_verified === true &&
      (/@(gmail|googlemail)\.com$/.test(email) || claims.hd?.toLowerCase() === domainOf(email)),
  },
  microsoft: {
    domains: MICROSOFT_DOMAINS,
    mailServers: /\.(protection\.outlook\.com|mx\.microsoft)\.?$/,
    authorize: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
    token: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
    client: (env) => ({ id: env.MICROSOFT_CLIENT_ID, secret: env.MICROSOFT_CLIENT_SECRET }),
    issuer: (claims) => `https://login.microsoftonline.com/${claims.tid}/v2.0`,
    // A company's administrator can put any address in the email claim, which is known as nOAuth.
    // So a personal account only counts for Microsoft's own domains, and a company account only
    // when Microsoft says that the company has proved the domain is theirs (xms_edov).
    owns: (claims, email) =>
      claims.tid === PERSONAL
        ? MICROSOFT_DOMAINS.test(domainOf(email))
        : [true, 1, "1", "true"].includes(claims.xms_edov),
  },
};

const isSetUp = (env: Env, name: keyof typeof PROVIDERS) => {
  const { id, secret } = PROVIDERS[name].client(env);
  return Boolean(id && secret);
};
export const canEmail = (env: Env) => Boolean(env.LOOPS_API_KEY && env.LOOPS_TEMPLATE);

/** The easiest way for somebody to confirm this address, or null if there is none. */
export async function methodFor(env: Env, email: string): Promise<Method | null> {
  const names = (Object.keys(PROVIDERS) as (keyof typeof PROVIDERS)[]).filter((name) => isSetUp(env, name));
  const domain = domainOf(email);
  let match = names.find((name) => PROVIDERS[name].domains.test(domain));
  if (!match && names.length) {
    const servers = await lookup(domain, "MX").catch(() => []);
    match = names.find((name) => servers.some((server) => PROVIDERS[name].mailServers.test(server.toLowerCase())));
  }
  return match ?? (canEmail(env) ? "email" : null);
}

interface Flow {
  provider: keyof typeof PROVIDERS;
  email: string;
  key: JsonWebKey;
  verifier: string;
  nonce: string;
}

export async function startCheck(env: Env, params: URLSearchParams): Promise<Response> {
  const email = readEmail(params.get("address"));
  let key: JsonWebKey;
  try {
    key = publicPart(JSON.parse(params.get("key") ?? ""));
    await readKey(key, OURS);
  } catch {
    throw new Refused("That link is incomplete.");
  }
  if (!email) throw new Refused("That link is incomplete.");
  const provider = await methodFor(env, email);
  if (!provider || provider === "email") throw new Refused("There is no sign-in for that address.");
  const flow: Flow = { provider, email, key, verifier: random(), nonce: random() };
  const state = await issue(env, "flow", JSON.stringify(flow));
  const { authorize, client } = PROVIDERS[provider];
  const query = new URLSearchParams({
    client_id: client(env).id!,
    redirect_uri: `${env.ORIGIN}/email/callback`,
    response_type: "code",
    scope: "openid email",
    state,
    nonce: flow.nonce,
    code_challenge: await sha256(flow.verifier),
    code_challenge_method: "S256",
    login_hint: email,
  });
  return Response.redirect(`${authorize}?${query}`, 303);
}

/** Back from the provider. The answer goes in the fragment, which browsers don't send to servers. */
export async function finishCheck(env: Env, params: URLSearchParams): Promise<Response> {
  const back = (answer: Record<string, string>) =>
    Response.redirect(`${env.MODERATION_URL}#${new URLSearchParams(answer)}`, 303);
  const kept = await use(env, "flow", params.get("state"));
  if (!kept) return back({ "email-error": "expired" });
  const flow = JSON.parse(kept) as Flow;
  const code = params.get("code");
  if (!code) return back({ "email-error": "cancelled" });

  const { token, client, issuer, owns } = PROVIDERS[flow.provider];
  const { id, secret } = client(env);
  const res = await fetch(token, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: id!,
      client_secret: secret!,
      redirect_uri: `${env.ORIGIN}/email/callback`,
      code_verifier: flow.verifier,
    }),
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  const answer = (await res.json().catch(() => ({}))) as any;
  if (!res.ok || !answer.id_token) {
    console.error("email provider", flow.provider, res.status, answer.error, answer.error_description);
    return back({ "email-error": "failed" });
  }
  // This came straight from the provider over TLS, so its signature adds nothing.
  const { claims } = decode(answer.id_token);
  const genuine =
    claims.iss === issuer(claims) &&
    claims.aud === id &&
    claims.nonce === flow.nonce &&
    claims.exp > Date.now() / 1000;
  if (!genuine) return back({ "email-error": "failed" });
  const email = readEmail(claims.email);
  if (email !== flow.email) return back({ "email-error": "different" });
  if (!owns(claims, email)) return back({ "email-error": "unsure" });
  return back({ "email-proof": await vouch(env, email, flow.key) });
}
