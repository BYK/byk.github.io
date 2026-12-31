/**
 * <site-comments subject="https://…" thread="at://…"> shows and accepts comments for one page.
 * The thread is the page's standard.site document, by default the one the page links to. Both
 * may change, or start out empty, and the subject goes last. Fires "commentschange" with { subject, count }.
 * Bluesky posts that link to the page are listed below the comments, and included in the count.
 * With passages="selector", readers can also comment on a passage of the text in that element.
 * <site-comments-queue> finishes sign-in and is where the owner moderates.
 */
import type { Account } from "./auth";
import { Passages, type Quote } from "./passages";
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
}
interface Post extends Comment {
  likes: number;
}
interface Bluesky {
  likes: number;
  reposts: number;
  posts: Post[];
}
/** A comment that is still being written, kept while its author is away to sign in. */
interface Unsent {
  draft: string;
  quote: Quote | null;
  replyTo: Comment | null;
  sendUntil: number;
}
interface Settings {
  owner: string;
  collection: string;
  overrideCollection: string;
  decisionCollection: string;
}
interface Decision {
  uri: string;
  action: "trust" | "block" | "hide";
  target: string;
  handle: string | null;
  text: string | null;
}

const API = new URL(import.meta.url).origin;
const SIGNED_IN_KEY = "site-comments:did";
const MAX_TEXT = 3000;
const BLUESKY = "https://bsky.social";
/** How long signing in may take for the comment to still be posted by itself afterwards. */
const SIGN_IN_TIME = 15 * 60_000;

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

async function api<T>(path: string, uri?: string, page?: string): Promise<T> {
  const res = await fetch(
    API + path,
    uri === undefined
      ? {}
      : {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ uri, page }),
        },
  );
  const body = await res.json();
  if (!res.ok) throw new Error(body.error);
  return body;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const formatDate = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

/** A handle that doesn't check out is never shown as though it did. */
const nameOf = (c: { handle: string | null; did?: string; target?: string }) =>
  c.handle ? `@${c.handle}` : (c.did ?? c.target ?? "Unknown account");

const avatarOf = (c: { did: string; handle: string | null }) => {
  const picture = h("img", { src: `${API}/avatar/${c.did}`, alt: "", loading: "lazy", width: 32, height: 32 });
  picture.onerror = () => picture.remove();
  return h("span", { class: "avatar", ariaHidden: "true" }, (c.handle ?? "?")[0].toUpperCase(), picture);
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
    const uri = await (action === "hide"
      ? this.account!.create(overrideCollection, { action, subject: target })
      : this.account!.create(decisionCollection, { action, target }));
    await api("/decisions", uri);
  }

  protected button(label: string, action: () => Promise<void>, kind = "link") {
    return h("button", { type: "button", class: kind, disabled: this.busy, onclick: () => void this.run(action) }, label);
  }

  /** Bluesky asks people who they are, so only those with an account elsewhere need to type it. */
  protected signInForm(scope: () => string, before?: () => void) {
    const signIn = (account: string) =>
      this.run(async () => {
        before?.();
        const auth = await import("./auth");
        await auth.signIn(API, this.metadata, account, scope());
      });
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
        { type: "button", class: "primary", disabled: this.busy, onclick: () => void signIn(BLUESKY) },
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
        h("a", { href: `https://bsky.app/profile/${c.did}`, rel: "nofollow ugc", class: "name" }, nameOf(c)),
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
    // Redrawing must not interrupt someone who is typing.
    const typing = this.root.activeElement;
    const field = typing instanceof HTMLTextAreaElement || typing instanceof HTMLInputElement;
    this.root.replaceChildren(
      h("style", {}, css),
      ...(this.view().filter(Boolean) as Node[]),
    );
    if (field) {
      const same = this.root.querySelector<HTMLTextAreaElement | HTMLInputElement>(
        typing.name ? `[name="${typing.name}"]` : typing.localName,
      );
      same?.focus({ preventScroll: true });
      same?.setSelectionRange(typing.selectionStart, typing.selectionEnd);
    }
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

class SiteComments extends Base {
  private comments: Comment[] = [];
  private waiting: Comment[] = [];
  private pending = 0;
  private bluesky: Bluesky = { likes: 0, reposts: 0, posts: [] };
  private open = false;
  private replyTo: Comment | null = null;
  private draft = "";
  private quote: Quote | null = null;
  /** Until when the restored draft should be posted as soon as we know who wrote it. */
  private sendUntil = 0;
  private passages: Passages | null = null;
  private subject = "";

  static observedAttributes = ["subject"];

  attributeChangedCallback() {
    if (this.isConnected) void this.start();
  }

  protected async start() {
    const canonical = document.querySelector<HTMLLinkElement>("link[rel=canonical]")?.href;
    const subject =
      this.getAttribute("subject") ?? canonical ?? location.origin + location.pathname;
    if (subject === this.subject) return;
    this.saveDraft();
    Object.assign(this, { subject, draft: "", quote: null, sendUntil: 0, replyTo: null, comments: [], waiting: [], pending: 0, bluesky: { likes: 0, reposts: 0, posts: [] } });
    this.error = this.notice = "";
    if (subject) await super.start();
  }

  private get thread() {
    const link = document.querySelector<HTMLLinkElement>("link[rel='site.standard.document']");
    return this.getAttribute("thread") ?? link?.getAttribute("href") ?? "";
  }
  private get unsent(): Unsent {
    const { draft, quote, replyTo } = this;
    return { draft, quote, replyTo, sendUntil: 0 };
  }
  private saveDraft(unsent = this.unsent, subject = this.subject) {
    if (!subject || !(unsent.draft.trim() || unsent.quote)) return;
    sessionStorage.setItem(`site-comments:unsent:${subject}`, JSON.stringify(unsent));
  }
  private restoreDraft() {
    const key = `site-comments:unsent:${this.subject}`;
    const saved = sessionStorage.getItem(key);
    if (!saved) return;
    sessionStorage.removeItem(key);
    Object.assign(this, JSON.parse(saved) as Unsent);
  }

  disconnectedCallback() {
    this.passages?.remove();
    this.passages = null;
  }

  private focusComposer() {
    this.passages?.close();
    requestAnimationFrame(() => {
      this.root.querySelector(".composer")?.scrollIntoView({ block: "center" });
      this.root.querySelector("textarea")?.focus({ preventScroll: true });
    });
  }

  /** Bring the highlights in the text in line with the comments. */
  private markPassages() {
    const article = document.querySelector(this.getAttribute("passages") || "site-comments-none");
    if (!article || !this.isConnected) return;
    this.passages ??= new Passages(
      article,
      this,
      (quote) => {
        Object.assign(this, { quote, replyTo: null });
        this.render();
        this.focusComposer();
      },
      (uris) => {
        const { roots, replies } = this.group(this.comments);
        const chosen = roots.filter((c) => uris.includes(c.uri) || replies.get(c.uri)?.some((r) => uris.includes(r.uri)));
        const items = chosen.flatMap((c) => [c, ...(replies.get(c.uri) ?? [])]);
        return h("ol", {}, ...this.threads(items, (c, replyTo) => this.comment(c, replyTo)));
      },
    );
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
    if (location.hash === "#comments") requestAnimationFrame(() => this.scrollIntoView());
    if (restoring) {
      this.render();
      this.account = await restoring;
      if (this.canModerate) await this.refresh();
    }
    // They pressed a button to post this and then had to sign in, so finish the job.
    const send = this.sendUntil > Date.now();
    this.sendUntil = 0;
    if (send && this.account && this.open) await this.run(() => this.post());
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
      const queue = await api<{ pending: Comment[] }>("/queue");
      this.waiting = queue.pending.filter((c) => c.subject === this.subject);
    }
  }

  private async post() {
    const { subject, thread, draft, quote, replyTo, unsent } = this;
    const text = draft.trim();
    if (!text) return;
    // The page may move on to another photo while this is being sent.
    const here = () => this.subject === subject;
    this.draft = "";
    let uri: string;
    try {
      uri = await this.account!.create(this.settings!.collection, {
        thread,
        textContent: text,
        ...(replyTo && { replyTo: replyTo.uri }),
        // The same shape as a Margin note's target. See README.md.
        ...(quote && { target: { source: subject, selector: { type: "TextQuoteSelector", ...quote } } }),
      });
    } catch (error) {
      if (here()) this.draft = draft;
      else this.saveDraft(unsent, subject);
      throw error;
    }
    if (here()) this.replyTo = this.quote = null;
    // From here the comment exists, so a problem must not look like a failed post.
    try {
      const { status } = await api<{ status: string }>("/comments", uri, subject);
      if (!here()) return;
      if (status === "pending") {
        this.notice =
          "Thanks! Your first comment here needs approving before it appears. After that, they appear straight away.";
      } else if (status === "hidden") {
        this.notice = "Saved to your account, but it won't be shown on this site.";
      }
      await this.refresh();
    } catch (error) {
      this.error = `Saved to your account, but it isn't showing here yet. ${message(error)}`;
    }
  }

  private async deleteOwn(c: Comment) {
    await this.account!.delete(c.uri);
    await api("/comments", c.uri);
    await this.refresh();
  }

  private async moderate(action: Decision["action"], target: string) {
    await this.decide(action, target);
    await this.refresh();
  }

  private comment(c: Comment, replyTo?: string) {
    const mine = this.account?.did === c.did;
    const moderate = this.canModerate && !mine;
    // We only have permission for our own kind of record.
    const ours = c.uri.split("/")[3] === this.settings?.collection;
    return this.body(
      c,
      [
        this.button("Reply", async () => {
          Object.assign(this, { replyTo: c, quote: null });
          this.focusComposer();
        }),
        mine && ours && this.button("Delete", () => this.deleteOwn(c)),
        moderate && this.button("Hide", () => this.moderate("hide", c.uri)),
        moderate && this.button("Block", () => this.moderate("block", c.did)),
      ],
      replyTo,
      this.passages?.has(c.uri) ? () => this.passages?.scrollTo(c.uri) : undefined,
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

  private composer() {
    if (!this.settings) return null;
    if (!this.open) return h("p", { class: "hint" }, "This page isn't open for comments yet.");
    const { collection } = this.settings;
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
          }),
        ),
      this.quote &&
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
      this.account
        ? h(
            "div",
            { class: "row" },
            this.button(this.busy ? "Posting…" : "Post comment", () => this.post(), "primary"),
            this.button("Sign out", async () => {
              await this.account!.signOut();
              this.account = null;
              this.waiting = [];
            }),
          )
        : this.signInForm(
            () => `atproto repo:${collection}?action=create&action=delete`,
            () => this.saveDraft({ ...this.unsent, sendUntil: Date.now() + SIGN_IN_TIME }),
          ),
      !this.account &&
        h(
          "p",
          { class: "hint" },
          "Your comment is posted once you've signed in. It is public and stored in your own account, so you can delete it at any time.",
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
              this.body(c, [
                this.button("Approve person", () => this.moderate("trust", c.did)),
                this.button("Hide", () => this.moderate("hide", c.uri)),
                this.button("Block", () => this.moderate("block", c.did)),
              ]),
            ),
          )
        : this.pending > 0 &&
          h("p", { class: "hint" }, `${this.pending} waiting for approval`),
      this.messages(),
      this.composer(),
      this.onBluesky(),
    ];
  }
}

class SiteCommentsQueue extends Base {
  private pending: Comment[] = [];
  private decisions: Decision[] = [];
  private connected = true;

  protected async load() {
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
    const { pending, decisions, connected, ...settings } = await api<
      Settings & { pending: Comment[]; decisions: Decision[]; connected: boolean }
    >("/queue");
    Object.assign(this, { pending, decisions, connected, settings });
  }

  private async moderate(action: Decision["action"], target: string) {
    await this.decide(action, target);
    await this.refresh();
  }

  private async undo(decision: Decision) {
    await this.account!.delete(decision.uri);
    await api("/decisions", decision.uri);
    await this.refresh();
  }

  protected view(): Child[] {
    if (!this.settings) return [this.messages()];
    if (!this.canModerate) {
      const { collection, overrideCollection, decisionCollection } = this.settings;
      const write = "?action=create&action=delete";
      return [
        h("h2", {}, "Moderate comments"),
        h("p", { class: "hint" }, "This page is for the site owner."),
        this.messages(),
        this.signInForm(() =>
          ["atproto", ...[collection, overrideCollection, decisionCollection].map((c) => `repo:${c}${write}`)].join(" "),
        ),
      ];
    }
    const labels = { trust: "Approved", block: "Blocked", hide: "Hidden" };
    return [
      h("h2", {}, "Waiting for approval"),
      this.messages(),
      this.pending.length === 0 && h("p", { class: "hint" }, "Nothing is waiting."),
      ...this.pending.map((c) =>
        this.body(c, [
          h("a", { href: `${c.subject}#comments`, class: "page" }, new URL(c.subject).pathname),
          this.button("Approve person", () => this.moderate("trust", c.did)),
          this.button("Hide", () => this.moderate("hide", c.uri)),
          this.button("Block", () => this.moderate("block", c.did)),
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
                d.action === "hide" && d.text && h("q", {}, d.text.slice(0, 80)),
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
