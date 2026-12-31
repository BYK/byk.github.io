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
  WHEN EXISTS (SELECT 1 FROM decisions WHERE action = 'trust' AND target = c.did)
    THEN 'shown'
  ELSE 'pending' END`;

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
