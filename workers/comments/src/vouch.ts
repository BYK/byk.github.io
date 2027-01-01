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
const LETTERS = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** They are asked for when needed, and last a minute. */
const MAX_LIFE = 5 * 60;

/** Keys are written in base58, which starts with a z. */
function readKey(text: string): Uint8Array {
  let value = 0n;
  for (const letter of text.slice(1)) {
    const digit = LETTERS.indexOf(letter);
    if (digit < 0) throw new Error("not base58");
    value = value * 58n + BigInt(digit);
  }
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
