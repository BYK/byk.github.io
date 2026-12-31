/**
 * People who comment with an email address, and the proof that the address is theirs.
 *
 * Chrome can prove it by itself, with the Email Verification Protocol. For every other browser this
 * is a shim: it makes the key, sends people to sign in to their email provider, and signs
 * the token they come back with. Either way the server gets the same kind of proof.
 */
import { newKey, OURS, publicPart, sha256, sign } from "../src/jwt";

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

const EMAIL_KEY = "site-comments:email";
const GUEST_KEY = "site-comments:guest";
const RECEIPTS_KEY = "site-comments:receipts";
const CONFIRM_KEY = "site-comments:confirm";
const CHECK_KEY = "site-comments:check";

const read = <T>(storage: Storage, key: string): T | null => JSON.parse(storage.getItem(key) ?? "null");
const write = (storage: Storage, key: string, value: unknown) =>
  value === null ? storage.removeItem(key) : storage.setItem(key, JSON.stringify(value));

export const getGuest = () => read<Guest>(localStorage, GUEST_KEY);
export const setGuest = (guest: Guest | null) => {
  write(localStorage, GUEST_KEY, guest);
  tell(GUEST_KEY);
};
/**
 * The address that this browser uses, so that nobody has to type it twice. It proves nothing.
 * Null if there has never been one, and "" once somebody has signed out.
 */
export const getEmail = () => localStorage.getItem(EMAIL_KEY);
export const setEmail = (email: string) => {
  localStorage.setItem(EMAIL_KEY, email);
  tell(EMAIL_KEY);
};
/** Browsers only tell other tabs about a change, so tell the rest of this page too. */
const tell = (key: string) => window.dispatchEvent(new StorageEvent("storage", { key }));
/** Call back when the address or the guest changes, in any tab. Returns a way to stop. */
export function onAddressChange(changed: () => void): () => void {
  const listen = ({ key }: StorageEvent) => {
    if (key === EMAIL_KEY || key === GUEST_KEY) changed();
  };
  window.addEventListener("storage", listen);
  return () => window.removeEventListener("storage", listen);
}
export const getConfirm = () => read<Confirm>(sessionStorage, CONFIRM_KEY);
export const setConfirm = (confirm: Confirm | null) => write(sessionStorage, CONFIRM_KEY, confirm);
/** Each one shows that a comment was posted from this browser. */
export const getReceipts = () => read<string[]>(localStorage, RECEIPTS_KEY) ?? [];
export const addReceipt = (receipt: string) =>
  write(localStorage, RECEIPTS_KEY, [...getReceipts(), receipt].slice(-20));
export const clearReceipts = () => write(localStorage, RECEIPTS_KEY, null);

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
  const key = await newKey(OURS);
  const back = location.pathname + location.search + (location.hash || "#comments");
  write(sessionStorage, CHECK_KEY, { key, back } satisfies Check);
  location.assign(`${api}/email/start?${new URLSearchParams({ address: email, key: JSON.stringify(publicPart(key)) })}`);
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
  const claims = {
    aud: location.origin,
    iat: Math.floor(Date.now() / 1000),
    nonce,
    sd_hash: await sha256(`${token}~`),
  };
  return `${token}~${await sign(check.key, { typ: "kb+jwt" }, claims)}`;
}
