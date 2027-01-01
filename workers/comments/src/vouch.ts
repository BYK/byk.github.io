/**
 * Checks the token that somebody's account server signs to say who they are. It is atproto's own way
 * to do that (https://atproto.com/specs/xrpc#inter-service-authentication-jwt), and it leaves no trace
 * in their account.
 */
import { p256 } from "@noble/curves/nist.js";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { isDid, resolveIdentity, type Identity } from "./atproto";
import { Refused, type Env } from "./common";
import { decode, fromBase64url } from "./jwt";
import { SIGN_IN_METHOD, serviceOf } from "./service";

/** Browsers can't check the first kind, and that is what nearly every account has. */
const CURVES = [
  { alg: "ES256K", prefix: [0xe7, 0x01], curve: secp256k1 },
  { alg: "ES256", prefix: [0x80, 0x24], curve: p256 },
];
/** Base58 leaves out 0, O, I and l, which look too much like others. A z in front says that it is base58. */
const BASE58 = /^z[1-9A-HJ-NP-Za-km-z]+$/;
/** They are asked for when needed, and last a minute. */
const MAX_LIFE = 5 * 60;

/** What a base58 character stands for. Each step goes past one that was left out. */
function digitOf(code: number): number {
  if (code <= 57) return code - 49; // 1 to 9
  if (code <= 90) return code - 56 - Number(code > 73) - Number(code > 79); // A to Z, without I and O
  return code - 64 - Number(code > 108); // a to z, without l
}

function readKey(text: string): Uint8Array {
  if (!BASE58.test(text)) throw new Error("not base58");
  let value = 0n;
  // parseInt only goes up to base 36.
  for (let i = 1; i < text.length; i++) value = value * 58n + BigInt(digitOf(text.charCodeAt(i)));
  const hex = value.toString(16);
  return Uint8Array.from((hex.length % 2 ? `0${hex}` : hex).match(/../g)!, (byte) => parseInt(byte, 16));
}

function isSigned(token: string, alg: string, key: string): boolean {
  const bytes = readKey(key);
  const kind = CURVES.find(({ prefix }) => prefix.every((byte, i) => bytes[i] === byte));
  if (kind?.alg !== alg) return false;
  const end = token.lastIndexOf(".");
  return kind.curve.verify(
    fromBase64url(token.slice(end + 1)),
    new TextEncoder().encode(token.slice(0, end)),
    bytes.slice(2),
  );
}

/** Whose token it is. */
export async function checkVouch(env: Env, token: unknown): Promise<Identity> {
  const refused = new Refused("We couldn't check that this account is yours. Please try again.", 403);
  if (typeof token !== "string" || token.length > 4000) throw refused;
  const now = Date.now() / 1000;
  let alg: string, did: string;
  try {
    const { header, claims } = decode(token);
    ({ alg } = header);
    did = claims.iss;
    const isOurs = claims.aud === serviceOf(env.ORIGIN) && claims.lxm === SIGN_IN_METHOD;
    if (!isOurs || !isDid(did) || !(claims.exp > now && claims.exp < now + MAX_LIFE)) throw refused;
    // Tokens for other purposes may be signed with the same key.
    if (["at+jwt", "refresh+jwt", "dpop+jwt"].includes(header.typ)) throw refused;
  } catch {
    throw refused;
  }
  const identity = await resolveIdentity(did);
  let good = false;
  try {
    good = identity.key !== null && isSigned(token, alg, identity.key);
  } catch (error) {
    console.warn("vouch", did, error);
  }
  if (!good) throw refused;
  return identity;
}
