/** The few atproto reads this Worker needs. Everything is fetched from its source. */

const DID = /^did:(plc:[a-z2-7]{24}|web:[a-z0-9]([a-z0-9.-]*[a-z0-9])?)$/;
const HANDLE = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;
const AT_URI = /^at:\/\/(did:[a-z]+:[a-z0-9.-]+)\/([a-zA-Z0-9.-]+)\/([a-zA-Z0-9._:~-]{1,512})$/;
const MAX_BODY = 256 * 1024;

/** The account or record definitely isn't there, as opposed to a failed request. */
export class Gone extends Error {}

export interface AtUri {
  uri: string;
  did: string;
  collection: string;
  rkey: string;
}

export interface Identity {
  did: string;
  pds: string;
  handle: string | null;
  /** What the account signs with, if it has a key that is written the current way. */
  key: string | null;
}

export const isDid = (value: unknown): value is string =>
  typeof value === "string" && DID.test(value);

export function parseAtUri(value: unknown): AtUri | null {
  if (typeof value !== "string") return null;
  const match = AT_URI.exec(value);
  if (!match || !isDid(match[1])) return null;
  return { uri: value, did: match[1], collection: match[2], rkey: match[3] };
}

/** Other people's servers are on the far end, so bound the time and the size. */
export async function read(url: string, headers: Record<string, string> = {}, maxBody = MAX_BODY) {
  const res = await fetch(url, {
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(5000),
  });
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (res.body) {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBody) {
        await reader.cancel();
        throw new Error(`${new URL(url).host}: response too large`);
      }
      chunks.push(value);
    }
  }
  const body = new Blob(chunks, { type: res.headers.get("content-type") ?? "" });
  return { status: res.status, ok: res.ok, body };
}

async function get(url: string, headers?: Record<string, string>, maxBody?: number) {
  const { status, ok, body } = await read(url, headers, maxBody);
  return { status, ok, text: await body.text() };
}

export async function getJson(
  url: string,
  headers?: Record<string, string>,
  maxBody?: number,
): Promise<any> {
  const res = await get(url, headers, maxBody);
  if (!res.ok) throw new Error(`${new URL(url).host}: HTTP ${res.status}`);
  return JSON.parse(res.text);
}

/** Look a handle up in DNS, then on its own domain. No atproto company involved. */
export async function resolveHandle(input: string): Promise<string | null> {
  const handle = input.trim().toLowerCase();
  if (handle.length > 253 || !HANDLE.test(handle)) return null;

  try {
    const query = new URLSearchParams({ name: `_atproto.${handle}`, type: "TXT" });
    const dns = await getJson(`https://cloudflare-dns.com/dns-query?${query}`, {
      accept: "application/dns-json",
    });
    for (const answer of dns.Answer ?? []) {
      const did = String(answer.data).replace(/"/g, "").match(/^did=(.+)$/)?.[1];
      if (isDid(did)) return did;
    }
  } catch {
    // Fall through to the web lookup.
  }

  try {
    const res = await get(`https://${handle}/.well-known/atproto-did`);
    const did = res.text.trim();
    if (res.ok && isDid(did)) return did;
  } catch {
    // Not resolvable.
  }
  return null;
}

/** Find where an account lives, and its handle if the handle points back at it. */
export async function resolveIdentity(did: string): Promise<Identity> {
  const res = await get(
    did.startsWith("did:plc:")
      ? `https://plc.directory/${did}`
      : `https://${did.slice("did:web:".length)}/.well-known/did.json`,
  );
  if (res.status === 404 || res.status === 410) throw new Gone(did);
  if (!res.ok) throw new Error(`${did}: HTTP ${res.status}`);
  const doc = JSON.parse(res.text);
  if (doc.id !== did) throw new Error(`${did}: document is for another account`);

  const service = (doc.service ?? []).find(
    (s: any) =>
      String(s.id).endsWith("#atproto_pds") && s.type === "AtprotoPersonalDataServer",
  );
  const pds = new URL(service?.serviceEndpoint);
  if (pds.protocol !== "https:") throw new Error(`${did}: insecure server`);

  // Without this check anyone could claim to be @byk.im.
  const claimed = (doc.alsoKnownAs ?? [])
    .find((name: unknown) => String(name).startsWith("at://"))
    ?.slice("at://".length)
    .toLowerCase();
  const verified = claimed ? (await resolveHandle(claimed)) === did : false;
  const method = (doc.verificationMethod ?? []).find((m: any) => ["#atproto", `${did}#atproto`].includes(m.id));
  const key = method?.type === "Multikey" ? String(method.publicKeyMultibase) : null;
  return { did, pds: pds.origin, handle: verified ? claimed : null, key };
}

const GONE = new Set([
  "RecordNotFound",
  "RepoNotFound",
  "RepoDeactivated",
  "RepoSuspended",
  "RepoTakendown",
]);

export async function getRecord(pds: string, at: AtUri): Promise<Record<string, unknown>> {
  const query = new URLSearchParams({ repo: at.did, collection: at.collection, rkey: at.rkey });
  const res = await get(`${pds}/xrpc/com.atproto.repo.getRecord?${query}`);
  let body: any;
  try {
    body = JSON.parse(res.text);
  } catch {
    throw new Error(`${pds}: not JSON (HTTP ${res.status})`);
  }
  if (!res.ok) {
    if (GONE.has(body?.error)) throw new Gone(at.uri);
    throw new Error(`${pds}: ${body?.error ?? `HTTP ${res.status}`}`);
  }
  return body.value ?? {};
}

export async function listRecords(
  pds: string,
  repo: string,
  collection: string,
): Promise<{ uri: string; value: Record<string, unknown> }[]> {
  const records: { uri: string; value: Record<string, unknown> }[] = [];
  let cursor: string | undefined;
  do {
    const query = new URLSearchParams({ repo, collection, limit: "100" });
    if (cursor) query.set("cursor", cursor);
    const page = await getJson(`${pds}/xrpc/com.atproto.repo.listRecords?${query}`);
    if (!page.records?.length) break;
    records.push(...page.records);
    cursor = page.cursor;
    // A partial list would look like revoked decisions, so refuse to return one.
    if (cursor && records.length >= 1000) throw new Error("too many decisions to list");
  } while (cursor);
  return records;
}
