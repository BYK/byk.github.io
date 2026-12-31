/**
 * People who comment with an email address, and the proof that the address is theirs.
 *
 * Chrome can prove it by itself, with the Email Verification Protocol. For every other browser this
 * is a shim: it makes the key, sends people to sign in to their email provider, and signs
 * the token they come back with. Either way the server gets the same kind of proof.
 */
export interface Guest {
  token: string;
  person: string;
  email: string;
}
/** What is still needed to confirm the address of a comment that was just posted. */
export interface Confirm {
  method: "google" | "microsoft" | "email" | null;
  receipt: string;
  email: string;
  emailed: boolean;
}

const GUEST_KEY = "site-comments:guest";
const RECEIPTS_KEY = "site-comments:receipts";
const CONFIRM_KEY = "site-comments:confirm";
const CHECK_KEY = "site-comments:check";
const ALGORITHM = { name: "ECDSA", namedCurve: "P-256" };

const read = <T>(storage: Storage, key: string): T | null => JSON.parse(storage.getItem(key) ?? "null");
const write = (storage: Storage, key: string, value: unknown) =>
  value === null ? storage.removeItem(key) : storage.setItem(key, JSON.stringify(value));

export const getGuest = () => read<Guest>(localStorage, GUEST_KEY);
export const setGuest = (guest: Guest | null) => write(localStorage, GUEST_KEY, guest);
export const getConfirm = () => read<Confirm>(sessionStorage, CONFIRM_KEY);
export const setConfirm = (confirm: Confirm | null) => write(sessionStorage, CONFIRM_KEY, confirm);
/** Each one shows that a comment was posted from this browser. */
export const getReceipts = () => read<string[]>(localStorage, RECEIPTS_KEY) ?? [];
export const addReceipt = (receipt: string) =>
  write(localStorage, RECEIPTS_KEY, [...getReceipts(), receipt].slice(-20));
export const clearReceipts = () => write(localStorage, RECEIPTS_KEY, null);

const base64url = (data: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(data as ArrayBuffer)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const bytes = (text: string) => new TextEncoder().encode(text);
export const sha256 = async (text: string) => base64url(await crypto.subtle.digest("SHA-256", bytes(text)));
export const newSecret = () => base64url(crypto.getRandomValues(new Uint8Array(32)));

/** Chrome only takes part on pages that have joined its trial. */
export const isNative = () => document.querySelector("meta[http-equiv='origin-trial' i]") !== null;

/** The field that Chrome puts its proof in when the form is submitted. */
export function proofField(nonce: string): HTMLInputElement {
  const field = document.createElement("input");
  field.type = "hidden";
  field.name = "proof";
  field.setAttribute("autocomplete", "email-verification-token");
  field.setAttribute("nonce", nonce);
  return field;
}

interface Check {
  key: JsonWebKey;
  back: string;
}

/** Go and sign in to the provider. This leaves the page. */
export async function startCheck(api: string, email: string) {
  const { privateKey } = (await crypto.subtle.generateKey(ALGORITHM, true, ["sign"])) as CryptoKeyPair;
  const key = await crypto.subtle.exportKey("jwk", privateKey);
  const back = location.pathname + location.search + (location.hash || "#comments");
  write(sessionStorage, CHECK_KEY, { key, back } satisfies Check);
  location.assign(`${api}/email/start?${new URLSearchParams({ address: email, key: `${key.x}.${key.y}` })}`);
}

/** Where they were when they left. Only ever a path on this site. */
export function whereFrom(): string | null {
  const back = read<Check>(sessionStorage, CHECK_KEY)?.back;
  return back && /^\/(?!\/)/.test(back) ? back : null;
}

/** Bind the token to this site, which only the browser that asked for it can do. */
export async function finishProof(token: string, nonce: string): Promise<string> {
  const check = read<Check>(sessionStorage, CHECK_KEY);
  sessionStorage.removeItem(CHECK_KEY);
  if (!check) throw new Error("Please confirm your address in the same browser tab that you started in.");
  const key = await crypto.subtle.importKey("jwk", check.key, ALGORITHM, false, ["sign"]);
  const part = (value: object) => base64url(bytes(JSON.stringify(value)));
  const claims = {
    aud: location.origin,
    iat: Math.floor(Date.now() / 1000),
    nonce,
    sd_hash: await sha256(`${token}~`),
  };
  const body = `${part({ typ: "kb+jwt", alg: "ES256" })}.${part(claims)}`;
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, bytes(body));
  return `${token}~${body}.${base64url(signature)}`;
}
