/**
 * Proof that somebody has an email address, without sending them an email, by the Email
 * Verification Protocol: https://datatracker.ietf.org/doc/draft-hardt-email-verification/
 *
 * The address's provider signs a token for a key in the browser, and the browser signs that
 * for this site. Chrome does it by itself for providers that take part. For everybody else this
 * Worker stands in for the provider, as Mozilla Persona did: providers.ts checks the address with
 * the provider's ordinary sign-in, `vouch` signs the token, and widget/email.ts plays the browser.
 * So there is one kind of proof, and one place that checks it.
 */
import { getJson } from "./atproto";
import type { Env } from "./common";
import { decode, newKey, OURS, publicPart, random, sha256, sign, verify } from "./jwt";
import { issue, use } from "./tokens";

const MAX_AGE = 10 * 60;
const SKEW = 60;
const HOST = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/;
// Good enough to look the domain up. Whether the address works is for its owner to show.
const EMAIL = /^[^\s@<>"(),:;[\]\\]{1,64}@([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/;

export function readEmail(value: unknown): string | null {
  const email = typeof value === "string" ? value.trim().toLowerCase() : "";
  return email.length <= 254 && EMAIL.test(email) ? email : null;
}

export const domainOf = (email: string) => email.slice(email.lastIndexOf("@") + 1);

export async function lookup(name: string, type: "TXT" | "MX"): Promise<string[]> {
  const code = { TXT: 16, MX: 15 }[type];
  const dns = await getJson(`https://cloudflare-dns.com/dns-query?${new URLSearchParams({ name, type })}`, {
    accept: "application/dns-json",
  });
  return (dns.Answer ?? [])
    .filter((answer: any) => answer.type === code)
    .map((answer: any) => String(answer.data).replace(/"/g, ""));
}

const recent = (iat: unknown) => {
  const age = Date.now() / 1000 - Number(iat);
  return age > -SKEW && age < MAX_AGE;
};

async function ownKey(env: Env): Promise<JsonWebKey> {
  // One for each algorithm, so that changing it makes a new key.
  const name = `issuer-${OURS}`;
  const read = () => env.DB.prepare("SELECT value FROM oauth WHERE key = ?").bind(name).first<string>("value");
  let kept = await read();
  if (!kept) {
    await env.DB.prepare("INSERT OR IGNORE INTO oauth (key, value) VALUES (?, ?)")
      .bind(name, JSON.stringify(await newKey(OURS)))
      .run();
    kept = await read();
  }
  return JSON.parse(kept!);
}

/** The keys that may sign for an address: its provider's, or ours when we stand in. */
async function keysFor(env: Env, email: string, issuer: string): Promise<JsonWebKey[]> {
  if (issuer === env.ORIGIN) return [publicPart(await ownKey(env))];
  const records = await lookup(`_email-verification.${domainOf(email)}`, "TXT");
  const host = records.length === 1 ? records[0].match(/^iss=(.+)$/)?.[1] : null;
  if (!host || !HOST.test(host) || issuer !== `https://${host}`) return [];
  const metadata = await getJson(`${issuer}/.well-known/email-verification`);
  if (metadata.issuer !== undefined && metadata.issuer !== issuer) return [];
  if (!String(metadata.jwks_uri).startsWith("https://")) return [];
  return (await getJson(metadata.jwks_uri)).keys ?? [];
}

export const newNonce = (env: Env) => issue(env, "nonce");

/** Sign for an address that we have checked ourselves. */
export async function vouch(env: Env, email: string, browserKey: JsonWebKey): Promise<string> {
  return sign(
    await ownKey(env),
    { typ: "evt+jwt" },
    {
      iss: env.ORIGIN,
      iat: Math.floor(Date.now() / 1000),
      jti: random(),
      email,
      email_verified: true,
      cnf: { jwk: publicPart(browserKey) },
    },
  );
}

/** The address that a proof shows, or null if anything about it is wrong. */
export async function checkProof(env: Env, proof: unknown, nonce: unknown): Promise<string | null> {
  if (typeof proof !== "string" || proof.length > 8000) return null;
  const parts = proof.split("~");
  if (parts.length !== 2) return null;
  const [token, binding] = parts;
  try {
    const [evt, kb] = [decode(token), decode(binding)];
    const email = readEmail(evt.claims.email);
    const key = evt.claims.cnf?.jwk;
    const sites = env.SITES.split(",").map((site) => site.trim());
    const sound =
      email &&
      key &&
      evt.header.typ === "evt+jwt" &&
      kb.header.typ === "kb+jwt" &&
      evt.claims.email_verified === true &&
      recent(evt.claims.iat) &&
      recent(kb.claims.iat) &&
      [evt, kb].every(({ claims }) => claims.exp === undefined || claims.exp > Date.now() / 1000 - SKEW) &&
      sites.includes(kb.claims.aud) &&
      typeof nonce === "string" &&
      kb.claims.nonce === nonce &&
      kb.claims.sd_hash === (await sha256(`${token}~`)) &&
      (await verify(binding, key));
    if (!sound) return null;
    const { kid } = evt.header;
    const keys = (await keysFor(env, email, evt.claims.iss)).filter((k: any) => !kid || !k.kid || k.kid === kid);
    for (const candidate of keys.slice(0, 10)) {
      if (await verify(token, candidate)) return (await use(env, "nonce", nonce)) === null ? null : email;
    }
  } catch (error) {
    console.warn("email proof", error);
  }
  return null;
}
