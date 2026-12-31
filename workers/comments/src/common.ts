export interface Env {
  DB: D1Database;
  LIMITER?: RateLimit;
  OWNER_DID: string;
  SITES: string;
  COLLECTION: string;
  OVERRIDES: string;
  DECISIONS: string;
  NOTES?: string;
  AVATARS_URL?: string;
  GRAVATAR_URL?: string;
  /** Where this Worker is. Part of the addresses of people and comments that live here. */
  ORIGIN: string;
  LOOPS_TEMPLATE?: string;
  LOOPS_SIGNUP_TEMPLATE?: string;
  LOOPS_API_KEY?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  MICROSOFT_CLIENT_ID?: string;
  MICROSOFT_CLIENT_SECRET?: string;
  MODERATION_URL: string;
  BACKLINKS_URL?: string;
  BLUESKY_URL?: string;
  NOTIFY_URL?: string;
}

export const DOCUMENT = "site.standard.document";
export const PUBLICATION = "site.standard.publication";

/** A problem worth telling the caller about. */
export class Refused extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

// ?1 is always the owner. Block beats trust, and the owner needs no approval.
export const STATUS = `CASE
  WHEN c.did = ?1 THEN CASE
    WHEN EXISTS (SELECT 1 FROM decisions WHERE action = 'hide' AND target = c.uri)
    THEN 'hidden' ELSE 'shown' END
  WHEN EXISTS (SELECT 1 FROM decisions
    WHERE (action = 'hide' AND target = c.uri) OR (action = 'block' AND target = c.did))
    THEN 'hidden'
  WHEN EXISTS (SELECT 1 FROM decisions
    WHERE (action = 'show' AND target = c.uri) OR (action = 'trust' AND target = c.did))
    THEN 'shown'
  ELSE 'pending' END`;

/** People and comments without an atproto account are known by an address on this Worker. */
export const guestComment = (env: Env, id: string) => `${env.ORIGIN}/c/${id}`;
export const guestPerson = (env: Env, id: string, confirmed: boolean) =>
  `${env.ORIGIN}/p/${confirmed ? "v" : "u"}-${id}`;

/** The URL if it is on one of our sites and in canonical form, otherwise null. */
export function ownPage(env: Env, value: unknown): string | null {
  if (typeof value !== "string" || value.length > 1000) return null;
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  const sites = env.SITES.split(",").map((site) => site.trim());
  return sites.includes(url.origin) && url.origin + url.pathname === value ? value : null;
}

/** The same page, however the link was written. Query strings are usually tracking. */
export function pageKey(value: unknown): string | null {
  if (typeof value !== "string" || !URL.canParse(value)) return null;
  const url = new URL(value);
  return url.host + url.pathname.replace(/\/+$/, "");
}
