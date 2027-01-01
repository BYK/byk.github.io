/** Keys, hashes and signed tokens (JWTs). Used by the Worker and by the widget. */

/** The kinds of signature that we can make and check. To support another, add it here. */
const ALGORITHMS = {
  ES256: { kty: "EC", crv: "P-256", key: { name: "ECDSA", namedCurve: "P-256" }, use: { name: "ECDSA", hash: "SHA-256" } },
  ES384: { kty: "EC", crv: "P-384", key: { name: "ECDSA", namedCurve: "P-384" }, use: { name: "ECDSA", hash: "SHA-384" } },
  Ed25519: { kty: "OKP", crv: "Ed25519", key: { name: "Ed25519" }, use: { name: "Ed25519" } },
};
export type Algorithm = keyof typeof ALGORITHMS;

/**
 * What we sign with where the choice is ours, which is the email proofs that don't come from Chrome.
 * To move to something else, change this. Signing in with atproto needs ES256, whatever this says.
 */
export const OURS: Algorithm = "ES384";

export const algorithmOf = ({ kty, crv }: JsonWebKey) =>
  (Object.keys(ALGORITHMS) as Algorithm[]).find((name) => ALGORITHMS[name].kty === kty && ALGORITHMS[name].crv === crv);

const bytes = (text: string) => new TextEncoder().encode(text);

export const base64url = (data: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(data as ArrayBuffer)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
export const fromBase64url = (text: string) =>
  Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

export const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)));
export const digest = (text: string) => crypto.subtle.digest("SHA-256", bytes(text));
export const sha256 = async (text: string) => base64url(await digest(text));

export async function newKey(algorithm: Algorithm): Promise<JsonWebKey> {
  const pair = (await crypto.subtle.generateKey(ALGORITHMS[algorithm].key, true, ["sign", "verify"])) as CryptoKeyPair;
  return (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
}

export const publicPart = ({ kty, crv, x, y }: JsonWebKey): JsonWebKey => ({ kty, crv, x, ...(y && { y }) });

/** Sign with whichever algorithm the key is for. */
export async function sign(key: JsonWebKey, header: object, claims: object) {
  const alg = algorithmOf(key)!;
  const part = (value: object) => base64url(bytes(JSON.stringify(value)));
  const body = `${part({ alg, ...header })}.${part(claims)}`;
  const signer = await crypto.subtle.importKey("jwk", key, ALGORITHMS[alg].key, false, ["sign"]);
  return `${body}.${base64url(await crypto.subtle.sign(ALGORITHMS[alg].use, signer, bytes(body)))}`;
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

/** A public key that `verify` can use. Throws if it isn't one. */
export async function readKey(key: JsonWebKey, algorithm = algorithmOf(key)) {
  if (!algorithm || algorithm !== algorithmOf(key)) throw new Error("not a key we can use");
  return crypto.subtle.importKey("jwk", publicPart(key), ALGORITHMS[algorithm].key, false, ["verify"]);
}

export async function verify(token: string, key: JsonWebKey): Promise<boolean> {
  const { alg } = decode(token).header;
  const algorithm = algorithmOf(key);
  // Ed25519 used to be called EdDSA.
  if (!algorithm || (alg === "EdDSA" ? "Ed25519" : alg) !== algorithm) return false;
  const end = token.lastIndexOf(".");
  return crypto.subtle.verify(
    ALGORITHMS[algorithm].use,
    await readKey(key),
    fromBase64url(token.slice(end + 1)),
    bytes(token.slice(0, end)),
  );
}
