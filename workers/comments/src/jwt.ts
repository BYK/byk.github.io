/** Keys, hashes and signed tokens (JWTs). */

const ECDSA = { name: "ECDSA", namedCurve: "P-256" };
const SHA = { name: "ECDSA", hash: "SHA-256" };
const bytes = (text: string) => new TextEncoder().encode(text);

export const base64url = (data: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(data as ArrayBuffer)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const fromBase64url = (text: string) =>
  Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

export const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)));
export const digest = (text: string) => crypto.subtle.digest("SHA-256", bytes(text));
export const sha256 = async (text: string) => base64url(await digest(text));

export async function newKey(): Promise<JsonWebKey> {
  const pair = (await crypto.subtle.generateKey(ECDSA, true, ["sign"])) as CryptoKeyPair;
  return (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
}

export const publicPart = ({ kty, crv, x, y }: JsonWebKey) => ({ kty, crv, x, y });

export async function sign(key: JsonWebKey, header: object, claims: object) {
  const part = (value: object) => base64url(bytes(JSON.stringify(value)));
  const body = `${part({ alg: "ES256", ...header })}.${part(claims)}`;
  const signer = await crypto.subtle.importKey("jwk", key, ECDSA, false, ["sign"]);
  return `${body}.${base64url(await crypto.subtle.sign(SHA, signer, bytes(body)))}`;
}

export interface Jwt {
  header: any;
  claims: any;
}

/** What a token says, which means nothing until `verify` has checked it. Throws if it isn't one. */
export function decode(token: string): Jwt {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("not a JWT");
  const [header, claims] = parts
    .slice(0, 2)
    .map((part) => JSON.parse(new TextDecoder().decode(fromBase64url(part))));
  return { header, claims };
}

export async function verify(token: string, key: JsonWebKey): Promise<boolean> {
  const { alg } = decode(token).header;
  const ed = (alg === "Ed25519" || alg === "EdDSA") && key.kty === "OKP" && key.crv === "Ed25519";
  const es = alg === "ES256" && key.kty === "EC" && key.crv === "P-256";
  if (!ed && !es) return false;
  const { kty, crv, x, y } = key;
  const end = token.lastIndexOf(".");
  const imported = await crypto.subtle.importKey(
    "jwk",
    es ? { kty, crv, x, y } : { kty, crv, x },
    es ? ECDSA : { name: "Ed25519" },
    false,
    ["verify"],
  );
  return crypto.subtle.verify(
    es ? SHA : { name: "Ed25519" },
    imported,
    fromBase64url(token.slice(end + 1)),
    bytes(token.slice(0, end)),
  );
}
