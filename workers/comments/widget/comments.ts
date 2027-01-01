/**
 * <site-comments subject="https://…" thread="at://…"> shows and accepts comments for one page.
 * The thread is the page's standard.site document, by default the one the page links to. Both
 * may change, or start out empty, and the subject goes last. Fires "commentschange" with { subject, count }.
 * Bluesky posts that link to the page are listed below the comments, and included in the count.
 * With passages="selector", readers can also comment on a passage of the text in that element.
 * <site-comments-queue> finishes sign-in, confirms email addresses, and is where the owner moderates.
 */
import type { Account } from "./auth";
import * as mail from "./email";
import { Passages, redraw, type Quote } from "./passages";
import css from "./style";

interface Comment {
  uri: string;
  did: string;
  handle: string | null;
  subject: string;
  parent: string | null;
  text: string;
  created_at: string;
  quote?: Quote | null;
  name?: string | null;
}
interface Post extends Comment {
  likes: number;
}
interface Bluesky {
  likes: number;
  reposts: number;
  posts: Post[];
}
interface Below {
  draft: string;
  quote: Quote | null;
  replyTo: Comment | null;
}
/** A comment that is still being written, kept while its author is away to sign in. */
interface Unsent {
  draft: string;
  quote: Quote | null;
  replyTo: Comment | null;
  /** If they were writing next to the text, the passage that was about, and what was in the form under the post. */
  passage: Quote | null;
  below: Below | null;
  sendUntil: number;
}
/** A comment on its way to wherever it is kept. */
interface Draft {
  subject: string;
  thread: string;
  text: string;
  replyTo?: string;
  target?: object;
}
interface Settings {
  owner: string;
  collection: string;
  overrideCollection: string;
  decisionCollection: string;
}
interface Decision {
  uri: string;
  action: "trust" | "block" | "hide" | "show";
  target: string;
  handle: string | null;
  name: string | null;
  text: string | null;
}
interface Queue extends Settings {
  pending: Comment[];
  decisions: Decision[];
  connected: boolean;
  /** Whether it includes comments that only the owner may see. */
  everything: boolean;
}
interface Confirmed {
  session: mail.Guest;
  /** Comments from elsewhere that used the same address. */
  others: Comment[];
  /** Whether they were signed up for emails, if they asked for that. */
  subscribed?: boolean;
}

const API = new URL(import.meta.url).origin;
const { SIGNED_IN_KEY } = mail;
const OWNER_KEY = "site-comments:owner";
/** Set if they signed in with an account, but chose to comment with their email address. */
const AS_GUEST_KEY = "site-comments:as-guest";
const NAME_KEY = "site-comments:name";
const MAX_TEXT = 3000;
const BLUESKY = "https://bsky.social";
/** How long signing in may take for the comment to still be posted by itself afterwards. */
const SIGN_IN_TIME = 15 * 60_000;

const EMAIL_ERRORS: Record<string, string> = {
  expired: "That took too long. Please try again from the comments.",
  cancelled: "Your address isn't confirmed, but your comment is still waiting for approval.",
  different: "You signed in with another address than the one you commented with. Please try again with the same one.",
  unsure: "That account can't confirm this address. Please ask for an email with a link instead.",
  failed: "Your email provider didn't confirm the address. Please try again, or ask for an email with a link.",
};

type Child = Node | string | false | null | undefined;
function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> & { class?: string } = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const { class: className, ...rest } = props;
  const node = Object.assign(document.createElement(tag), rest);
  if (className) node.className = className;
  node.append(...(children.filter(Boolean) as (Node | string)[]));
  return node;
}

/** Bluesky's logo. */
function butterfly() {
  const [svg, path] = ["svg", "path"].map((tag) => document.createElementNS("http://www.w3.org/2000/svg", tag));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  path.setAttribute(
    "d",
    "M5.202 2.857C7.954 4.922 10.913 9.11 12 11.358c1.087-2.247 4.046-6.436 6.798-8.501C20.783 1.366 24 .213 24 3.883c0 .732-.42 6.156-.667 7.037-.856 3.061-3.978 3.842-6.755 3.37 4.854.826 6.089 3.562 3.422 6.299-5.065 5.196-7.28-1.304-7.847-2.97-.104-.305-.152-.448-.153-.327 0-.121-.05.022-.153.327-.568 1.666-2.782 8.166-7.847 2.97-2.667-2.737-1.432-5.473 3.422-6.3-2.777.473-5.899-.308-6.755-3.369C.42 10.04 0 4.615 0 3.883c0-3.67 3.217-2.517 5.202-1.026",
  );
  svg.append(path);
  return svg;
}

async function api<T>(path: string, body?: object, token?: string): Promise<T> {
  const res = await fetch(API + path, {
    method: body ? "POST" : "GET",
    headers: {
      ...(body && { "content-type": "application/json" }),
      ...(token && { authorization: `Bearer ${token}` }),
    },
    body: body && JSON.stringify(body),
  });
  const result = await res.json();
  if (!res.ok) throw new Error(result.error);
  return result;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const formatDate = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

/** A handle that doesn't check out is never shown as though it did. */
const nameOf = (c: { name?: string | null; handle: string | null; did?: string; target?: string }) =>
  c.name ? c.name : c.handle ? `@${c.handle}` : (c.did ?? c.target ?? "Unknown account");

/** People without an atproto account have a web address instead of a DID. */
const isGuest = (did: string) => !did.startsWith("did:");
const isUnconfirmed = (did: string) => did.startsWith(`${API}/p/u-`);

const avatarOf = (c: Comment) => {
  const initial = (c.name || c.handle || "?")[0].toUpperCase();
  const picture = !isUnconfirmed(c.did) &&
    h("img", { src: `${API}/avatar/${encodeURIComponent(c.did)}`, alt: "", loading: "lazy", width: 32, height: 32 });
  if (picture) picture.onerror = () => picture.remove();
  return h("span", { class: "avatar", ariaHidden: "true" }, initial, picture);
};

const plural = (n: number, word: string) => `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;

/** Where to see something that was written in another app, or null for a comment made here. */
function elsewhere(uri: string) {
  const [, , did, collection, rkey] = uri.split("/");
  if (collection === "app.bsky.feed.post") {
    return { label: "View on Bluesky", url: `https://bsky.app/profile/${did}/post/${rkey}` };
  }
  return collection.startsWith("at.margin.") ? { label: "Written with Margin", url: "https://margin.at" } : null;
}

const shorten = (text: string) => (text.length > 200 ? `${text.slice(0, 200).trimEnd()}…` : text);

abstract class Base extends HTMLElement {
  protected root = this.attachShadow({ mode: "open" });
  protected account: Account | null = null;
  protected settings: Settings | null = null;
  protected busy = false;
  protected error = "";
  protected notice = "";
  private handle = "";
  private otherAccount = false;
  private starts = 0;

  protected get metadata() {
    return new URL(
      this.getAttribute("client") ?? "/comments/client-metadata.json",
      location.origin,
    ).href;
  }
  protected get canModerate() {
    return Boolean(
      this.account &&
        this.settings &&
        this.account.did === this.settings.owner &&
        this.account.canWrite(this.settings.overrideCollection) &&
        this.account.canWrite(this.settings.decisionCollection),
    );
  }

  protected abstract load(): Promise<void>;
  protected abstract view(): Child[];

  connectedCallback() {
    void this.start();
  }

  protected async start() {
    const start = ++this.starts;
    try {
      await this.load();
    } catch (error) {
      console.error("site-comments", error);
      if (start !== this.starts) return;
      this.error = "Comments could not be loaded. Try refreshing the page.";
    }
    this.render();
  }

  /** Run one action at a time, showing what went wrong if it fails. */
  protected async run(action: () => Promise<void>) {
    if (this.busy) return;
    this.busy = true;
    this.error = this.notice = "";
    this.render();
    try {
      await action();
    } catch (error) {
      console.error("site-comments", error);
      this.error = message(error);
    }
    this.busy = false;
    this.render();
  }

  protected async decide(action: Decision["action"], target: string) {
    const { overrideCollection, decisionCollection } = this.settings!;
    const uri = await (action === "hide" && target.startsWith("at://")
      ? this.account!.create(overrideCollection, { action, subject: target })
      : this.account!.create(decisionCollection, { action, target }));
    await api("/decisions", { uri });
  }

  /** Show the server that this is the owner. See src/owner.ts. */
  private async unlock(): Promise<string> {
    if (!this.account!.canVouch) throw new Error(`Please sign in again at ${location.host}/comments/.`);
    const { key } = await api<{ key: string }>("/owner", { token: await this.account!.vouch(API) });
    localStorage.setItem(OWNER_KEY, key);
    return key;
  }

  /** What is waiting, including what isn't public if the owner is asking. */
  protected async loadQueue(): Promise<Queue> {
    const queue = await api<Queue>("/queue", undefined, localStorage.getItem(OWNER_KEY) ?? undefined);
    this.settings ??= queue;
    if (queue.everything || !this.canModerate) return queue;
    try {
      return await api<Queue>("/queue", undefined, await this.unlock());
    } catch (error) {
      console.error("site-comments", error);
      this.error = `Comments from people without an atproto account can't be shown. ${message(error)}`;
      return queue;
    }
  }

  protected moderation(c: Comment, moderate: (action: Decision["action"], target: string) => Promise<void>) {
    return [
      // Anybody can use an address that isn't confirmed, so approving covers this one comment.
      isUnconfirmed(c.did)
        ? this.button("Approve comment", () => moderate("show", c.uri))
        : this.button("Approve person", () => moderate("trust", c.did)),
      this.button("Hide", () => moderate("hide", c.uri)),
      this.button("Block", () => moderate("block", c.did)),
    ];
  }

  protected button(label: string, action: () => Promise<void>, kind = "link") {
    return h("button", { type: "button", class: kind, disabled: this.busy, onclick: () => void this.run(action) }, label);
  }

  /** The owner also needs permission to moderate. */
  protected async signIn(account: string, moderate = false) {
    const { collection, overrideCollection, decisionCollection } = this.settings!;
    const collections = [collection, ...(moderate ? [overrideCollection, decisionCollection] : [])];
    const scope = ["atproto", ...collections.map((c) => `repo:${c}?action=create&action=delete`)].join(" ");
    localStorage.removeItem(AS_GUEST_KEY);
    const auth = await import("./auth");
    await auth.signIn(API, this.metadata, account, scope);
  }

  /** Bluesky asks people who they are, so only those with an account elsewhere need to type it. */
  protected signInForm(go: (account: string) => Promise<void>) {
    const signIn = (account: string) => this.run(() => go(account));
    const input = h("input", {
      name: "handle",
      value: this.handle,
      placeholder: "you.bsky.social",
      autocomplete: "username",
      autocapitalize: "none",
      spellcheck: false,
      required: true,
      disabled: this.busy,
      oninput: () => {
        this.handle = input.value;
      },
    });
    const form = h(
      "form",
      { class: "signin" },
      h("label", {}, h("span", {}, "Your handle"), input),
      h("button", { type: "submit", class: "primary", disabled: this.busy }, "Sign in"),
    );
    form.onsubmit = (event) => {
      event.preventDefault();
      void signIn(input.value.trim().replace(/^@/, ""));
    };
    const other = h("details", { open: this.otherAccount }, h("summary", {}, "Use another atproto account"), form);
    other.ontoggle = () => {
      this.otherAccount = other.open;
    };
    return h(
      "div",
      { class: "accounts" },
      h(
        "button",
        { type: "button", class: "secondary", disabled: this.busy, onclick: () => void signIn(BLUESKY) },
        butterfly(),
        this.busy ? "One moment…" : "Continue with Bluesky",
      ),
      other,
    );
  }

  protected body(c: Comment, extra: Child[], replyTo?: string, toPassage?: () => void) {
    const post = elsewhere(c.uri);
    return h(
      "article",
      { class: "comment" },
      h(
        "header",
        {},
        avatarOf(c),
        isGuest(c.did)
          ? h("span", { class: "name" }, nameOf(c))
          : h("a", { href: `https://bsky.app/profile/${c.did}`, rel: "nofollow ugc", class: "name" }, nameOf(c)),
        isUnconfirmed(c.did) && h("span", { class: "hint" }, "Email not confirmed"),
        c.did === this.settings?.owner && h("span", { class: "badge" }, "Author"),
        h("time", { dateTime: c.created_at }, formatDate(c.created_at)),
      ),
      c.quote &&
        h(
          "blockquote",
          {},
          toPassage
            ? h("button", { type: "button", title: "Show in the text", onclick: toPassage }, shorten(c.quote.exact))
            : shorten(c.quote.exact),
        ),
      h("p", { class: "text" }, replyTo && h("span", { class: "to" }, `${replyTo} `), c.text || (post && "Shared this page")),
      (post || extra.some(Boolean)) &&
        h(
          "footer",
          {},
          post && h("a", { href: post.url, rel: "nofollow ugc", class: "page" }, post.label),
          ...extra,
        ),
    );
  }

  protected render() {
    redraw(this.root, () =>
      this.root.replaceChildren(h("style", {}, css), ...(this.view().filter(Boolean) as Node[])),
    );
  }

  protected messages() {
    return h(
      "div",
      { role: "status" },
      this.error && h("p", { class: "error" }, this.error),
      this.notice && h("p", { class: "notice" }, this.notice),
    );
  }
}

/** The account that the server has for the signed-in address. Kept for as long as the script runs. */
interface Known {
  token: string;
  link: Pick<mail.Profile, "did" | "handle"> | null;
}
let known: Known | null = null;
let syncing = Promise.resolve();

class SiteComments extends Base {
  private comments: Comment[] = [];
  private waiting: Comment[] = [];
  private pending = 0;
  private bluesky: Bluesky = { likes: 0, reposts: 0, posts: [] };
  private open = false;
  private replyTo: Comment | null = null;
  private draft = "";
  private quote: Quote | null = null;
  /** The passage whose card is open. The form is on that card then, instead of under the post. */
  private passage: Quote | null = null;
  /** What was in the form under the post when the card opened. */
  private below: Below | null = null;
  /** What people started to write on other cards, by passage. */
  private drafts = new Map<string, string>();
  /** Whether the card has the form, or only a button for it. */
  private writing = false;
  /** Until when the restored draft should be posted as soon as we know who wrote it. */
  private sendUntil = 0;
  private passages: Passages | null = null;
  private subject = "";
  private guest = mail.getGuest();
  private confirm = mail.getConfirm();
  private name = localStorage.getItem(NAME_KEY) ?? "";
  private email = mail.getEmail() ?? "";
  /** Asking for the address, because we don't know it or because they want to use another. */
  private askEmail = !this.email;
  private asGuest = localStorage.getItem(AS_GUEST_KEY) !== null;
  /** Finding out whether they are still signed in. */
  private restoring = false;
  private stopListening: (() => void) | null = null;
  /** Makes Chrome's proof of an email address good for one comment. */
  private proofNonce = "";

  static observedAttributes = ["subject"];

  attributeChangedCallback() {
    if (this.isConnected) void this.start();
  }

  protected async start() {
    const canonical = document.querySelector<HTMLLinkElement>("link[rel=canonical]")?.href;
    const subject =
      this.getAttribute("subject") ?? canonical ?? location.origin + location.pathname;
    if (subject === this.subject) return;
    this.passages?.close();
    this.saveDraft();
    this.drafts.clear();
    Object.assign(this, { subject, draft: "", quote: null, sendUntil: 0, replyTo: null, comments: [], waiting: [], pending: 0, bluesky: { likes: 0, reposts: 0, posts: [] } });
    this.error = this.notice = "";
    if (subject) await super.start();
  }

  private get thread() {
    const link = document.querySelector<HTMLLinkElement>("link[rel='site.standard.document']");
    return this.getAttribute("thread") ?? link?.getAttribute("href") ?? "";
  }
  private get unsent(): Unsent {
    const { draft, quote, replyTo, passage, below } = this;
    return { draft, quote, replyTo, passage, below, sendUntil: 0 };
  }
  private saveDraft(unsent = this.unsent, subject = this.subject) {
    if (!subject || !(unsent.draft.trim() || unsent.quote || unsent.below?.draft)) return;
    sessionStorage.setItem(`site-comments:unsent:${subject}`, JSON.stringify(unsent));
  }
  private restoreDraft() {
    const key = `site-comments:unsent:${this.subject}`;
    const saved = sessionStorage.getItem(key);
    if (!saved) return;
    sessionStorage.removeItem(key);
    Object.assign(this, JSON.parse(saved) as Unsent);
  }

  connectedCallback() {
    if (this.stopListening) return super.connectedCallback();
    const askAgain = () => {
      const { account, guest } = this;
      if (!account || account.canVouch || !guest || !mail.isLinked(guest.email)) return;
      void this.run(() => this.signInToComment(account.did));
    };
    document.addEventListener("linkaccount", askAgain);
    const stop = mail.onPersonChange(() => {
      const email = mail.getEmail() ?? "";
      this.guest = mail.getGuest();
      if (email !== this.email) Object.assign(this, { email, askEmail: !email });
      if (this.settings && !this.busy) this.render();
      this.sync();
    });
    this.stopListening = () => {
      document.removeEventListener("linkaccount", askAgain);
      stop();
    };
    super.connectedCallback();
  }

  disconnectedCallback() {
    this.stopListening?.();
    this.stopListening = null;
    this.passages?.remove();
    this.passages = null;
  }

  private focusComposer() {
    requestAnimationFrame(() => {
      const area = (this.passage ? this.passages!.root : this.root).querySelector("textarea");
      (this.passage ? area : this.root.querySelector(".composer"))?.scrollIntoView({ block: this.passage ? "nearest" : "center" });
      area?.focus({ preventScroll: true });
    });
  }

  protected render() {
    super.render();
    this.passages?.draw();
  }

  /** Open the card next to a passage. What they were writing elsewhere is kept. */
  private openPassage(quote: Quote, writing: boolean) {
    if (this.busy) return;
    this.leavePassage();
    const { draft, replyTo, quote: about } = this;
    const kept = this.drafts.get(quote.exact) ?? "";
    this.error = this.notice = "";
    Object.assign(this, { below: { draft, replyTo, quote: about }, passage: quote, quote, replyTo: null, draft: kept });
    this.writing = writing || kept !== "";
    if (!this.passages!.open(quote)) this.leavePassage();
    this.render();
    if (writing) this.focusComposer();
  }

  /** Put back the form under the post. */
  private leavePassage() {
    const { passage, below } = this;
    if (!passage) return;
    this.drafts.set(passage.exact, this.draft);
    Object.assign(this, { passage: null, below: null, draft: "", quote: null, replyTo: null, ...below });
    this.error = this.notice = "";
  }

  /** What goes on the card. */
  private card(): Node[] {
    const here = this.passages!.here;
    const { roots, replies } = this.group(this.comments);
    const chosen = roots.filter((c) => here.includes(c.uri) || replies.get(c.uri)?.some((r) => here.includes(r.uri)));
    const items = chosen.flatMap((c) => [c, ...(replies.get(c.uri) ?? [])]);
    const { exact } = this.passage!;
    return [
      h(
        "div",
        { class: "top" },
        h("h2", {}, items.length ? plural(items.length, "comment") : "New comment"),
        h("button", { type: "button", class: "link", onclick: () => this.passages!.close() }, "Close"),
      ),
      h("blockquote", { class: "about" }, shorten(exact)),
      items.length > 0 &&
        h(
          "ol",
          {},
          // The passage is marked in the text, so only say so if a comment is about a different part.
          ...this.threads(items, (c, replyTo) => this.comment(c.quote?.exact === exact ? { ...c, quote: null } : c, replyTo, true)),
        ),
      this.messages(),
      this.confirmation(),
      this.writing || !this.open
        ? this.composer()
        : this.button(
            items.length ? "Add a comment" : "Write another",
            async () => {
              this.writing = true;
              this.focusComposer();
            },
            "secondary",
          ),
    ].filter(Boolean) as Node[];
  }

  /** Bring the highlights in the text in line with the comments. */
  private markPassages() {
    const article = document.querySelector(this.getAttribute("passages") || "site-comments-none");
    if (!article || !this.isConnected) return;
    this.passages ??= new Passages(article, this, {
      choose: (quote, write) => this.openPassage(quote, write),
      show: () => (this.passage ? this.card() : []),
      closed: () => {
        this.leavePassage();
        this.render();
      },
    });
    const quotes = this.comments.flatMap((c) => (c.quote ? [[c.uri, c.quote] as const] : []));
    this.passages.update(new Map(quotes), this.open);
  }

  protected async load() {
    this.restoreDraft();
    const restoring =
      !this.account && localStorage.getItem(SIGNED_IN_KEY)
        ? import("./auth").then((auth) => auth.restore(API, this.metadata))
        : null;
    await this.refresh();
    if (this.passage && !this.passages?.open(this.passage)) {
      // The text has changed, so carry on under the post.
      const { draft, quote, replyTo } = this;
      this.leavePassage();
      Object.assign(this, { draft, quote, replyTo });
    }
    this.writing = this.passage !== null;
    if (location.hash === "#comments" && !this.passage) requestAnimationFrame(() => this.scrollIntoView());
    if (restoring) {
      this.restoring = true;
      this.render();
      this.account = await restoring.finally(() => {
        this.restoring = false;
      });
      if (this.canModerate) await this.refresh();
    }
    // They pressed a button to post this and then had to sign in, so finish the job.
    const send = this.sendUntil > Date.now();
    this.sendUntil = 0;
    if (send && this.account && this.open) await this.run(() => this.post());
    this.sync();
  }

  private async refresh() {
    const { subject } = this;
    const query = new URLSearchParams({ subject, thread: this.thread });
    const { comments, pending, open, bluesky, ...settings } = await api<
      Settings & { comments: Comment[]; pending: number; open: boolean; bluesky: Bluesky }
    >(`/comments?${query}`);
    // Someone flicking through photos may be on another one by now.
    if (subject !== this.subject) return;
    this.settings = settings;
    this.comments = comments;
    this.pending = pending;
    this.open = open;
    this.bluesky = bluesky;
    this.markPassages();
    const count = comments.length + bluesky.posts.length;
    this.dispatchEvent(
      new CustomEvent("commentschange", { bubbles: true, detail: { subject, count } }),
    );
    if (this.canModerate) {
      const queue = await this.loadQueue();
      this.waiting = queue.pending.filter((c) => c.subject === this.subject);
    }
  }

  /** The account that they comment with, unless they chose their email address. */
  private get author() {
    return this.asGuest && this.otherAddress ? null : this.account;
  }
  /** The email address, if it isn't just another name for the account. */
  private get otherAddress() {
    return mail.isLinked(this.address) ? null : this.address;
  }
  /** The email address that we would use, if we know one. */
  private get address() {
    return this.guest?.email ?? this.email;
  }

  /** Their text is kept, and posted afterwards if they had pressed a button for that. */
  private signInToComment(account: string, sendUntil = 0) {
    this.saveDraft({ ...this.unsent, sendUntil });
    // Signing in again must not take away what the owner could do.
    return this.signIn(account, this.canModerate);
  }

  /** Bring what this browser knows about their account and email address in line with the server. */
  private async syncLink() {
    const { account, guest, settings } = this;
    if (!settings || this.restoring) return;
    const same = () => this.account === account && this.guest?.token === guest?.token;
    if (guest) {
      if (known?.token !== guest.token) {
        known = { token: guest.token, ...(await api<{ link: Known["link"] }>("/link", undefined, guest.token)) };
        if (!same()) return;
        if (account && known.link?.did === account.did) mail.setLinked(guest.email, true, true);
        // They unlinked them in another browser.
        else if (mail.isSaved(guest.email)) mail.setLinked(guest.email, false);
        this.render();
      }
      if (!account?.canVouch || !mail.isLinked(guest.email) || mail.isSaved(guest.email)) return;
      await api("/link", { token: await account.vouch(API) }, guest.token);
      // They may have changed their mind in the meantime.
      if (!mail.isLinked(guest.email)) return void (await api("/link/delete", {}, guest.token));
      known.link = account.profile;
      if (same()) mail.setLinked(guest.email, true, true);
    } else if (account?.canVouch && sessionStorage.getItem(mail.FIND_KEY) === account.did) {
      sessionStorage.removeItem(mail.FIND_KEY);
      const { session, subscribed } = await api<{ session: mail.Guest | null; subscribed: boolean }>("/link/find", {
        token: await account.vouch(API),
      });
      if (!session || !same()) return;
      known = { token: session.token, link: account.profile };
      mail.setLinked(session.email, true, true);
      mail.setGuest(session);
      mail.setEmail(session.email);
      if (subscribed) this.dispatchEvent(new CustomEvent("subscribed", { bubbles: true, detail: session.email }));
    }
  }

  /** One at a time, and never in the way: commenting works without it. */
  private sync() {
    syncing = syncing.then(() => this.syncLink()).catch((error) => console.warn("site-comments: link", error));
  }

  private commentAs(guest: boolean) {
    return async () => {
      this.asGuest = guest;
      this.askEmail = !this.email;
      if (guest) localStorage.setItem(AS_GUEST_KEY, "1");
      else localStorage.removeItem(AS_GUEST_KEY);
    };
  }

  /** Out of everything. Leaving the other one signed in would only surprise them. */
  private signOutButton() {
    return this.button("Sign out", async () => {
      const { account, guest } = this;
      this.account = this.guest = null;
      this.asGuest = false;
      this.email = "";
      this.askEmail = true;
      this.waiting = [];
      localStorage.removeItem(OWNER_KEY);
      localStorage.removeItem(AS_GUEST_KEY);
      mail.setEmail("");
      mail.setGuest(null);
      await Promise.all([account?.signOut(), guest && api("/email/signout", {}, guest.token)]);
    });
  }

  /** `write` puts the comment where its author keeps them, and says whether it is shown. */
  private async post(write = this.writeRecord) {
    const { subject, thread, draft, quote, replyTo, passage, unsent } = this;
    const text = draft.trim();
    if (!text) return;
    // The page may move on to another photo while this is being sent.
    const here = () => this.subject === subject;
    // Or they may have closed the card.
    const sameForm = () => here() && this.passage === passage;
    this.draft = "";
    let sent: Awaited<ReturnType<typeof write>>;
    try {
      sent = await write.call(this, {
        subject,
        thread,
        text,
        replyTo: replyTo?.uri,
        // The same shape as a Margin note's target. See README.md.
        target: quote ? { source: subject, selector: { type: "TextQuoteSelector", ...quote } } : undefined,
      });
    } catch (error) {
      if (sameForm()) this.draft = draft;
      else if (here() && passage) this.drafts.set(passage.exact, draft);
      else if (here() && this.below) this.below.draft = draft;
      else this.saveDraft(unsent, subject);
      throw error;
    }
    if (sameForm()) {
      this.replyTo = null;
      this.quote = passage;
      this.writing = false;
    }
    // From here the comment exists, so a problem must not look like a failed post.
    try {
      const status = await sent();
      if (!here()) return;
      if (this.confirm && !this.author) {
        this.notice = "Thanks! Your comment will appear once it's approved.";
      } else if (status === "pending") {
        this.notice =
          "Thanks! Your first comment here needs approving before it appears. After that, they appear straight away.";
      } else if (status === "hidden") {
        this.notice = "Saved, but it won't be shown on this site.";
      }
      await this.refresh();
    } catch (error) {
      this.error = `Saved, but it isn't showing here yet. ${message(error)}`;
    }
  }

  private async writeRecord({ subject, thread, text, replyTo, target }: Draft) {
    const toRecord = replyTo?.startsWith("at://");
    const uri = await this.account!.create(this.settings!.collection, {
      thread,
      textContent: text,
      ...(toRecord && { replyTo }),
      // Comments from people without an atproto account aren't records, but do have an address.
      ...((target || (replyTo && !toRecord)) && { target: target ?? { source: replyTo } }),
    });
    return async () => (await api<{ status: string }>("/comments", { uri, page: subject })).status;
  }

  private writeAsGuest(extra: object) {
    return async ({ subject, ...comment }: Draft) => {
      const { name, email, guest } = this;
      const { status, session, receipt, confirm, emailed } = await api<{
        status: string;
        session?: mail.Guest;
        receipt?: string;
        confirm?: mail.Confirm["method"];
        emailed?: boolean;
      }>("/email/comment", { ...comment, ...extra, page: subject, name, email }, guest?.token);
      localStorage.setItem(NAME_KEY, name);
      this.askEmail = false;
      if (!guest) mail.setEmail(email);
      this.proofNonce = "";
      if (session) mail.setGuest((this.guest = session));
      if (receipt) mail.addReceipt(receipt);
      this.confirm = receipt ? { method: confirm ?? null, receipt, email, emailed: Boolean(emailed) } : null;
      mail.setConfirm(this.confirm);
      return async () => status;
    };
  }

  private async deleteOwn(c: Comment) {
    if (isGuest(c.did)) {
      await api("/email/delete", { uri: c.uri }, this.guest!.token);
    } else {
      await this.account!.delete(c.uri);
      await api("/comments", { uri: c.uri });
    }
    await this.refresh();
  }

  private async moderate(action: Decision["action"], target: string) {
    await this.decide(action, target);
    await this.refresh();
  }

  private comment(c: Comment, replyTo?: string, onCard = false) {
    const mine = [this.account?.did, this.guest?.person].includes(c.did);
    const moderate = this.canModerate && !mine;
    // We only have permission for our own kind of record.
    const ours = isGuest(c.did) || c.uri.split("/")[3] === this.settings?.collection;
    return this.body(
      c,
      [
        this.button("Reply", async () => {
          if (!onCard) this.passages?.close();
          Object.assign(this, { replyTo: c, quote: null, writing: true });
          this.focusComposer();
        }),
        mine && ours && this.button("Delete", () => this.deleteOwn(c)),
        moderate && this.button("Hide", () => this.moderate("hide", c.uri)),
        moderate && this.button("Block", () => this.moderate("block", c.did)),
      ],
      replyTo,
      !onCard && c.quote && this.passages?.has(c.uri) ? () => this.openPassage(c.quote!, false) : undefined,
    );
  }

  private blueskyPost(p: Post, replyTo?: string) {
    const moderate = this.canModerate && p.did !== this.settings!.owner;
    return this.body(
      p,
      [
        p.likes > 0 && h("span", { class: "hint" }, plural(p.likes, "like")),
        moderate && this.button("Hide", () => this.moderate("hide", p.uri)),
        moderate && this.button("Block", () => this.moderate("block", p.did)),
      ],
      replyTo,
    );
  }

  /** Replies sit under the comment that started them, one level deep. */
  private group<T extends Comment>(items: T[]) {
    const byUri = new Map(items.map((c) => [c.uri, c]));
    const rootOf = (c: T) => {
      const seen = new Set<string>();
      let current = c;
      while (current.parent && byUri.has(current.parent) && !seen.has(current.uri)) {
        seen.add(current.uri);
        current = byUri.get(current.parent)!;
      }
      return seen.has(current.uri) ? c : current;
    };
    const replies = new Map<string, T[]>();
    const roots: T[] = [];
    for (const c of items) {
      const root = rootOf(c);
      if (root === c) roots.push(c);
      else replies.set(root.uri, [...(replies.get(root.uri) ?? []), c]);
    }
    return { byUri, roots, replies };
  }

  private threads<T extends Comment>(items: T[], show: (item: T, replyTo?: string) => Node) {
    const { byUri, roots, replies } = this.group(items);
    return roots.map((root) =>
      h(
        "li",
        {},
        show(root),
        replies.has(root.uri) &&
          h(
            "ol",
            {},
            ...replies.get(root.uri)!.map((c) => {
              const parent = byUri.get(c.parent!);
              return h("li", {}, show(c, parent && parent !== root ? nameOf(parent) : undefined));
            }),
          ),
      ),
    );
  }

  private onBluesky() {
    const { likes, reposts, posts } = this.bluesky;
    if (!likes && !reposts && !posts.length) return null;
    const totals = [likes && plural(likes, "like"), reposts && plural(reposts, "repost")];
    return h(
      "section",
      { class: "bluesky" },
      h("h2", {}, "On Bluesky"),
      totals.some(Boolean) &&
        h("p", { class: "hint" }, `${totals.filter(Boolean).join(" and ")} on posts linking here`),
      posts.length > 0 && h("ol", {}, ...this.threads(posts, (p, replyTo) => this.blueskyPost(p, replyTo))),
    );
  }

  private get accountName() {
    return this.account ? mail.accountName(this.account.profile) : "";
  }

  private accountForm() {
    const { otherAddress } = this;
    return h(
      "div",
      { class: "who" },
      h(
        "p",
        { class: "hint" },
        `Commenting as ${this.accountName}. `,
        otherAddress && this.button(`Use ${otherAddress} instead`, this.commentAs(true)),
      ),
      h(
        "div",
        { class: "row" },
        this.button(this.busy ? "Posting…" : "Post comment", () => this.post(), "primary"),
        this.signOutButton(),
      ),
    );
  }

  private guestForm() {
    const field = (label: string, key: "name" | "email", props: Partial<HTMLInputElement>) => {
      const input = h("input", { name: key, value: this[key], required: true, disabled: this.busy, ...props });
      input.oninput = () => {
        this[key] = input.value;
      };
      return h("label", {}, h("span", {}, label), input);
    };
    const { guest, askEmail } = this;
    const linkedAccount = known?.token === guest?.token ? known?.link : null;
    const address = guest?.email ?? (askEmail ? null : this.email);
    const website = h("input", { name: "website", tabIndex: -1, autocomplete: "off" });
    const form = h(
      "form",
      { class: "guest" },
      field("Name", "name", { autocomplete: "name", maxLength: 60 }),
      !address && field("Email (never shown)", "email", { type: "email", autocomplete: "email" }),
      h("div", { class: "trap", ariaHidden: "true" }, website),
      h("button", { type: "submit", class: "primary", disabled: this.busy }, this.busy ? "One moment…" : "Post comment"),
      (guest || this.account) && this.signOutButton(),
    );
    let proof: HTMLInputElement | null = null;
    if (!address && mail.isNative()) {
      const add = () => {
        proof ??= form.appendChild(mail.proofField(this.proofNonce));
      };
      if (this.proofNonce) add();
      else {
        form.addEventListener(
          "focusin",
          () =>
            void api<{ nonce: string }>("/email/nonce").then(({ nonce }) => {
              this.proofNonce = nonce;
              add();
            }, console.error),
          { once: true },
        );
      }
    }
    form.onsubmit = async (event) => {
      event.preventDefault();
      // Chrome fills the proof in around now, if it has one.
      if (proof && !proof.value) await new Promise((resolve) => setTimeout(resolve));
      const { proofNonce: nonce } = this;
      const extra = { website: website.value, ...(proof?.value && { proof: proof.value, nonce }) };
      void this.run(() => this.post(this.writeAsGuest(extra)));
    };
    return h(
      "div",
      { class: "who" },
      address &&
        h(
          "p",
          { class: "hint" },
          `Commenting as ${address}, which is never shown. `,
          !guest &&
            this.button("Change", async () => {
              this.askEmail = true;
              requestAnimationFrame(() => this.root.querySelector<HTMLInputElement>("[type=email]")?.select());
            }),
        ),
      this.account && h("p", { class: "hint" }, this.button(`Use ${this.accountName} instead`, this.commentAs(false))),
      guest &&
        !this.account &&
        linkedAccount &&
        h(
          "p",
          { class: "hint" },
          this.button(`Use ${mail.accountName(linkedAccount)} instead`, () => this.signInToComment(linkedAccount.did)),
        ),
      form,
      !guest && !this.account && h("p", { class: "or" }, "or"),
      !guest &&
        !this.account &&
        this.signInForm((account) => this.signInToComment(account, Date.now() + SIGN_IN_TIME)),
    );
  }

  /** Shown after commenting with an address that isn't confirmed yet. */
  private confirmation() {
    const { confirm } = this;
    if (!confirm || this.author || this.guest) return null;
    const { method, email, emailed, receipt } = confirm;
    const why = "Then your picture can be shown, and you can delete your comments.";
    const provider = method === "google" ? "Google" : method === "microsoft" ? "Microsoft" : null;
    if (!provider && !emailed) return null;
    return h(
      "div",
      { class: "notice" },
      h("p", {}, emailed ? `We sent a link to ${email}. Open it to confirm the address is yours. ${why}` : `Is ${email} yours? Confirm it. ${why}`),
      !emailed &&
        h(
          "div",
          { class: "row" },
          this.button(`Confirm with ${provider}`, () => mail.startCheck(API, email), "secondary"),
          this.button("Email me a link instead", async () => {
            const answer = await api<{ emailed: boolean }>("/email/link", { receipt });
            if (!answer.emailed) throw new Error("We can't send an email right now. Your comment is still waiting for approval.");
            mail.setConfirm((this.confirm = { ...confirm, emailed: true }));
          }),
        ),
    );
  }

  private composer() {
    if (!this.settings) return null;
    if (!this.open) return h("p", { class: "hint" }, "This page isn't open for comments yet.");
    const area = h("textarea", {
      value: this.draft,
      maxLength: MAX_TEXT,
      rows: 4,
      placeholder: "Add a comment",
      ariaLabel: "Your comment",
      disabled: this.busy,
      oninput: () => {
        this.draft = area.value;
      },
    });
    return h(
      "div",
      { class: "composer" },
      this.replyTo &&
        h(
          "p",
          { class: "replying" },
          `Replying to ${nameOf(this.replyTo)} `,
          this.button("Cancel", async () => {
            this.replyTo = null;
            this.quote = this.passage;
          }),
        ),
      this.quote &&
        !this.passage &&
        h(
          "div",
          { class: "replying" },
          "Commenting on this passage ",
          this.button("Cancel", async () => {
            this.quote = null;
          }),
          h("blockquote", {}, shorten(this.quote.exact)),
        ),
      area,
      this.restoring ? h("p", { class: "hint" }, "Signing you in…") : this.author ? this.accountForm() : this.guestForm(),
      !this.restoring &&
        !this.account &&
        !this.guest &&
        h(
          "details",
          {},
          h("summary", {}, "Where does my comment go?"),
          h(
            "p",
            { class: "hint" },
            "With an email address, it is kept by this site. Your address is never shown. It is used to confirm that you are you, and for your Gravatar picture. With Bluesky or another atproto account, your comment is stored in that account, and is public there.",
          ),
        ),
    );
  }

  protected view(): Child[] {
    const count = this.comments.length;
    return [
      h("h2", {}, count ? `Comments (${count})` : "Comments"),
      count > 0 && h("ol", {}, ...this.threads(this.comments, (c, replyTo) => this.comment(c, replyTo))),
      this.canModerate && this.waiting.length > 0
        ? h(
            "section",
            { class: "waiting" },
            h("h3", {}, "Waiting for approval"),
            ...this.waiting.map((c) =>
              this.body(c, this.moderation(c, (action, target) => this.moderate(action, target))),
            ),
          )
        : this.pending > 0 &&
          h("p", { class: "hint" }, `${this.pending} waiting for approval`),
      ...(this.passage
        ? [
            this.button(
              "Add a comment",
              async () => {
                this.passages!.close();
                this.focusComposer();
              },
              "secondary",
            ),
          ]
        : [this.messages(), this.confirmation(), this.composer()]),
      this.onBluesky(),
    ];
  }
}

class SiteCommentsQueue extends Base {
  private pending: Comment[] = [];
  private decisions: Decision[] = [];
  private connected = true;
  /** A link from an email, before anyone has said that they want to use it. */
  private link = "";
  private about = { comments: true, signUp: false };
  private confirmed: Confirmed | null = null;
  private done = "";

  /** Somebody is here to confirm an email address, not to moderate. */
  private async confirmEmail(): Promise<boolean> {
    const answer = new URLSearchParams(location.hash.slice(1));
    const [proof, link, error] = ["proof", "link", "error"].map((name) => answer.get(`email-${name}`));
    if (!proof && !link && !error) return false;
    history.replaceState(null, "", location.pathname + location.search);
    if (link) {
      try {
        this.about = await api("/email/about", { link });
        this.link = link;
      } catch (error) {
        this.done = message(error);
      }
    } else if (error) {
      this.done = EMAIL_ERRORS[error] ?? EMAIL_ERRORS.failed;
    } else {
      const back = mail.whereFrom();
      try {
        const { nonce } = await api<{ nonce: string }>("/email/nonce");
        await this.finishEmail({ proof: await mail.finishProof(proof!, nonce), nonce });
        if (back && !this.confirmed!.others.length) location.replace(back);
      } catch (error) {
        console.error("site-comments", error);
        this.done = message(error);
      }
    }
    return true;
  }

  private async finishEmail(how: object) {
    this.confirmed = await api<Confirmed>("/email/confirm", { ...how, receipts: mail.getReceipts() });
    mail.setGuest(this.confirmed.session);
    mail.setConfirm(null);
    mail.clearReceipts();
    this.link = "";
    const { subscribed, session } = this.confirmed;
    // The site can then stop offering it.
    if (subscribed) this.dispatchEvent(new CustomEvent("subscribed", { bubbles: true, detail: session.email }));
  }

  private emailView(): Child[] | null {
    const back = mail.whereFrom();
    const goBack = back && h("p", {}, h("a", { href: back, class: "page" }, "Go back to the comments"));
    if (this.done) return [h("h2", {}, "Your email address"), h("p", {}, this.done), goBack];
    if (this.link) {
      const { link } = this;
      const { comments, signUp } = this.about;
      const onlySignUp = signUp && !comments;
      const box = h("input", { type: "checkbox", checked: true });
      return [
        h("h2", {}, onlySignUp ? "Get new posts by email?" : "Was this you?"),
        onlySignUp
          ? h("p", {}, "Confirm that this is your address, and you'll get an email when there's a new post. You can unsubscribe with one click. It also lets you comment here with this address.")
          : h("p", {}, "Someone commented on this site with your email address. If it was you, confirm it to manage your comments."),
        signUp && comments && h("label", { class: "claim" }, box, "Also email me when there's a new post"),
        this.messages(),
        h(
          "div",
          { class: "row" },
          this.button(
            onlySignUp ? "Yes, sign me up" : "Yes, it was me",
            () => this.finishEmail({ link, signUp: signUp && box.checked }),
            "primary",
          ),
          this.button(onlySignUp ? "No, don't use my address" : "No, delete it and don't use my address", async () => {
            await api("/email/refuse", { link });
            this.done = `Done. ${comments ? "Those comments are deleted, and your" : "Your"} address won't be used here unless you confirm it yourself.`;
          }),
        ),
      ];
    }
    if (!this.confirmed) return null;
    const { others, session, subscribed } = this.confirmed;
    if (!others.length) {
      const emails =
        subscribed === undefined
          ? ""
          : subscribed
            ? "You'll get an email when there's a new post. "
            : "We couldn't sign you up for emails just now, so please try that again. ";
      return [h("h2", {}, "Thanks, that's confirmed"), h(
          "p",
          {},
          emails,
          !localStorage.getItem(SIGNED_IN_KEY)
            ? `You can now comment as ${session.email} in this browser.`
            : `Your comments still come from ${mail.accountName(mail.getProfile() ?? { handle: null })}.` +
                (mail.isLinked(session.email) ? "" : ` You can switch to ${session.email} below any post.`),
        ), goBack];
    }
    const boxes = others.map((c) => h("input", { type: "checkbox", checked: true, value: c.uri }));
    return [
      h("h2", {}, "Are these yours?"),
      h("p", {}, "These comments used your address before you confirmed it. Untick any that you didn't write, and they will be deleted."),
      ...others.map((c, i) =>
        h(
          "label",
          { class: "claim" },
          boxes[i],
          h("span", {}, h("b", {}, nameOf(c)), ` on ${new URL(c.subject).pathname}`, h("span", { class: "text" }, c.text)),
        ),
      ),
      this.messages(),
      this.button(
        "Save",
        async () => {
          const pick = (mine: boolean) => boxes.filter((box) => box.checked === mine).map((box) => box.value);
          await api("/email/claim", { mine: pick(true), notMine: pick(false) }, session.token);
          this.confirmed = { session, others: [], subscribed };
        },
        "primary",
      ),
    ];
  }

  protected async load() {
    if (await this.confirmEmail()) return;
    const auth = await import("./auth");
    try {
      this.account = await auth.finishSignIn(API, this.metadata);
    } catch (error) {
      console.error("site-comments", error);
      this.error = "Sign-in didn't complete. Please try again.";
    }
    if (!this.account && localStorage.getItem(SIGNED_IN_KEY)) {
      this.account = await auth.restore(API, this.metadata);
    }
    await this.refresh();
  }

  private async refresh() {
    const { pending, decisions, connected, ...settings } = await this.loadQueue();
    Object.assign(this, { pending, decisions, connected, settings });
  }

  private async moderate(action: Decision["action"], target: string) {
    await this.decide(action, target);
    await this.refresh();
  }

  private async undo(decision: Decision) {
    await this.account!.delete(decision.uri);
    await api("/decisions", { uri: decision.uri });
    await this.refresh();
  }

  protected view(): Child[] {
    const email = this.emailView();
    if (email) return email;
    if (!this.settings) return [this.messages()];
    // The owner has to sign in again if they last did before we asked for what this needs.
    if (!this.canModerate || !this.account!.canVouch) {
      return [
        h("h2", {}, "Moderate comments"),
        h("p", { class: "hint" }, "This page is for the site owner."),
        this.messages(),
        this.signInForm((account) => this.signIn(account, true)),
      ];
    }
    const labels = { trust: "Approved", block: "Blocked", hide: "Hidden", show: "Approved comment by" };
    return [
      h("h2", {}, "Waiting for approval"),
      this.messages(),
      this.pending.length === 0 && h("p", { class: "hint" }, "Nothing is waiting."),
      ...this.pending.map((c) =>
        this.body(c, [
          h("a", { href: `${c.subject}#comments`, class: "page" }, new URL(c.subject).pathname),
          ...this.moderation(c, (action, target) => this.moderate(action, target)),
        ]),
      ),
      !this.connected &&
        h(
          "section",
          {},
          h("h2", {}, "Album and photo records"),
          h(
            "p",
            { class: "hint" },
            "Albums and photos need standard.site records in your account, so that other apps can find them and their comments. Allow this site to write those records, and nothing else.",
          ),
          h("a", { href: `${API}/connect`, class: "page" }, "Connect your account"),
        ),
      this.decisions.length > 0 && h("h2", {}, "Decisions"),
      this.decisions.length > 0 &&
        h(
          "ul",
          { class: "decisions" },
          ...this.decisions.map((d) =>
            h(
              "li",
              {},
              h(
                "span",
                {},
                h("b", {}, labels[d.action]),
                ` ${nameOf(d)}`,
                ["hide", "show"].includes(d.action) && d.text && h("q", {}, d.text.slice(0, 80)),
              ),
              this.button("Undo", () => this.undo(d)),
            ),
          ),
        ),
    ];
  }
}

customElements.define("site-comments", SiteComments);
customElements.define("site-comments-queue", SiteCommentsQueue);
