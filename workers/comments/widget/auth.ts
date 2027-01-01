/**
 * Signing in and writing to the visitor's own account. This is the heavy part,
 * so comments.ts only loads it for people who sign in.
 */
import { BrowserOAuthClient, OAuthResolverError, type OAuthSession } from "@atproto/oauth-client-browser";
import { SIGN_IN_METHOD, serviceOf } from "../src/service";
import { FIND_KEY, getProfile, setProfile, type Profile } from "./email";

const RETURN_KEY = "site-comments:return";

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
    readonly profile: Profile,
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

  /** People who signed in before we asked for this need to do it again. */
  get canVouch() {
    return this.scope.split(" ").some((s) => s.split("?")[0] === `rpc:${SIGN_IN_METHOD}`);
  }

  /** A token from their server that tells ours who they are. It works nowhere else, and for a minute. */
  async vouch(api: string): Promise<string> {
    const query = new URLSearchParams({ aud: serviceOf(api), lxm: SIGN_IN_METHOD });
    const res = await this.session.fetchHandler(`/xrpc/com.atproto.server.getServiceAuth?${query}`);
    const { token, message } = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(message ?? `Your account server said ${res.status}.`);
    return token;
  }

  async signOut() {
    setProfile(null);
    await this.session.signOut();
  }
}

/** What to call them, and their address if they let us see it. Only for show. */
async function findProfile(session: OAuthSession): Promise<Profile> {
  const { did } = session;
  try {
    const res = await session.fetchHandler("/xrpc/com.atproto.server.getSession");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { handle, email, emailConfirmed } = await res.json();
    return {
      did,
      handle: typeof handle === "string" && handle !== "handle.invalid" ? handle : null,
      email: typeof email === "string" && emailConfirmed === true ? email.toLowerCase() : null,
    };
  } catch (error) {
    console.warn("site-comments: no profile", error);
    return { did, handle: null, email: null };
  }
}

async function toAccount(session: OAuthSession, known: Profile | null = null) {
  const [{ scope }, profile] = await Promise.all([session.getTokenInfo(false), known ?? findProfile(session)]);
  if (!known) setProfile(profile);
  return new Account(session, scope, profile);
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
    const client = await getClient(api, metadata);
    // The rest is for linking the account to an email address, and the same for everyone.
    const others = client.clientMetadata.scope?.split(" ").filter((s) => /^(account|rpc):/.test(s)) ?? [];
    await client.signInRedirect(account, { scope: [scope, ...others].join(" ") });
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
    sessionStorage.setItem(FIND_KEY, session.did);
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
    const known = getProfile();
    if (result) return await toAccount(result.session, known?.did === result.session.did && known.handle ? known : null);
  } catch (error) {
    console.info("site-comments: session ended", error);
  }
  setProfile(null);
  return null;
}
