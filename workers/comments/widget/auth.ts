/**
 * Signing in and writing to the visitor's own account. This is the heavy part,
 * so comments.ts only loads it for people who sign in.
 */
import { BrowserOAuthClient, OAuthResolverError, type OAuthSession } from "@atproto/oauth-client-browser";

const RETURN_KEY = "site-comments:return";
/** Set while signed in, so other visitors never download this file. */
export const SIGNED_IN_KEY = "site-comments:did";
/** What to call them. Looked up when they sign in, and only for show. */
const HANDLE_KEY = "site-comments:handle";

let client: Promise<BrowserOAuthClient> | undefined;

function getClient(api: string, metadata: string) {
  return (client ??= (async () => {
    const isLocal = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
    if (!isLocal) return BrowserOAuthClient.load({ clientId: metadata, handleResolver: api });
    // Account servers can't fetch metadata from a laptop, so atproto has a
    // built-in client for local development that carries it in the address.
    const { redirect_uris, scope } = await (await fetch(metadata)).json();
    const redirect = `http://127.0.0.1:${location.port}${new URL(redirect_uris[0]).pathname}`;
    const params = new URLSearchParams({ redirect_uri: redirect, scope });
    return new BrowserOAuthClient({
      handleResolver: api,
      clientMetadata: `http://localhost?${params}` as never,
    });
  })());
}

export class Account {
  constructor(
    private session: OAuthSession,
    private scope: string,
    readonly handle: string | null,
  ) {}

  get did(): string {
    return this.session.did;
  }

  canWrite(collection: string) {
    return this.scope.split(" ").some((s) => s.split("?")[0] === `repo:${collection}`);
  }

  private async call(method: string, body: object) {
    const res = await this.session.fetchHandler(`/xrpc/com.atproto.repo.${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repo: this.did, ...body }),
    });
    const result = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(result.message ?? `Your account server said ${res.status}.`);
    return result;
  }

  async create(collection: string, record: object): Promise<string> {
    const { uri } = await this.call("createRecord", {
      collection,
      // Account servers don't know this record type, so they can't validate it.
      validate: false,
      record: { $type: collection, ...record, createdAt: new Date().toISOString() },
    });
    return uri;
  }

  async delete(uri: string) {
    const [collection, rkey] = uri.split("/").slice(3);
    await this.call("deleteRecord", { collection, rkey });
  }

  async signOut() {
    localStorage.removeItem(SIGNED_IN_KEY);
    localStorage.removeItem(HANDLE_KEY);
    await this.session.signOut();
  }
}

async function findHandle(session: OAuthSession): Promise<string | null> {
  try {
    const query = new URLSearchParams({ repo: session.did });
    const res = await session.fetchHandler(`/xrpc/com.atproto.repo.describeRepo?${query}`);
    const { handle, handleIsCorrect } = await res.json();
    return res.ok && handleIsCorrect && typeof handle === "string" ? handle : null;
  } catch (error) {
    console.warn("site-comments: no handle", error);
    return null;
  }
}

async function toAccount(session: OAuthSession, known: string | null = null) {
  const [{ scope }, handle] = await Promise.all([session.getTokenInfo(false), known ?? findHandle(session)]);
  localStorage.setItem(SIGNED_IN_KEY, session.did);
  if (handle) localStorage.setItem(HANDLE_KEY, handle);
  else localStorage.removeItem(HANDLE_KEY);
  return new Account(session, scope, handle);
}

/**
 * Sends the visitor to sign in, then does not return. `account` is a handle, or the address of a
 * server that will ask who they are.
 */
export async function signIn(api: string, metadata: string, account: string, scope: string) {
  sessionStorage.setItem(
    RETURN_KEY,
    // Keep an existing fragment: the gallery uses it to say which photo is open.
    location.pathname + location.search + (location.hash || "#comments"),
  );
  try {
    await (await getClient(api, metadata)).signInRedirect(account, { scope });
  } catch (error) {
    console.error("site-comments", error);
    throw new Error(
      error instanceof OAuthResolverError && !account.startsWith("https://")
        ? `Couldn't find an account called ${account}. Check the handle and try again.`
        : "Your account server didn't accept the sign-in. Please try again later.",
    );
  }
}

/** Finish signing in on the callback page, then go back to where they were. */
export async function finishSignIn(api: string, metadata: string): Promise<Account | null> {
  const oauth = await getClient(api, metadata);
  const params = oauth.readCallbackParams();
  if (!params) return null;
  const back = sessionStorage.getItem(RETURN_KEY);
  sessionStorage.removeItem(RETURN_KEY);
  // Only ever a path on this site.
  const target = back && /^\/(?!\/)/.test(back) ? new URL(back, location.origin) : null;
  const elsewhere = target && target.pathname !== location.pathname ? target : null;
  try {
    const { session } = await oauth.initCallback(params);
    const account = await toAccount(session);
    if (elsewhere) location.replace(elsewhere);
    return account;
  } catch (error) {
    // Pressing "Deny" isn't worth an error page.
    if (params.get("error") === "access_denied" && elsewhere) {
      location.replace(elsewhere);
      return null;
    }
    throw error;
  }
}

export async function restore(api: string, metadata: string): Promise<Account | null> {
  const oauth = await getClient(api, metadata);
  try {
    const result = await oauth.initRestore();
    const same = result?.session.did === localStorage.getItem(SIGNED_IN_KEY);
    if (result) return await toAccount(result.session, same ? localStorage.getItem(HANDLE_KEY) : null);
  } catch (error) {
    console.info("site-comments: session ended", error);
  }
  localStorage.removeItem(SIGNED_IN_KEY);
  return null;
}
