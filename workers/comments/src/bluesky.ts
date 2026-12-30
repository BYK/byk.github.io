/**
 * Finds Bluesky posts that link to a page, and the replies to them. The backlink index says
 * which posts to look at. What they say, and how many likes they have, comes from Bluesky.
 */
import { getJson, isDid, parseAtUri } from "./atproto";

export const POST = "app.bsky.feed.post";

export interface Post {
  uri: string;
  did: string;
  handle: string | null;
  parent: string | null;
  text: string;
  created_at: string;
  linked: 0 | 1;
  likes: number;
  reposts: number;
}

// The free plan allows 50 requests a visit, shared with looking for ordinary comments.
const MAX_SOURCES = 4;
const MAX_POSTS = 50;
const MAX_THREADS = 8;
const MAX_REPLIES = 100;
const MAX_LINKS_PER_PERSON = 5;
const POSTS_PER_REQUEST = 25;
const MAX_THREAD_BYTES = 2 * 1024 * 1024;

// Bluesky's own moderation, and people who asked not to be shown to signed-out readers.
const UNWANTED = new Set([
  "!hide",
  "!warn",
  "!takedown",
  "!suspend",
  "!no-unauthenticated",
  "porn",
  "sexual",
  "nudity",
  "graphic-media",
  "gore",
  "spam",
]);

/** The same page, however the link was written. Query strings are usually tracking. */
function pageKey(value: unknown): string | null {
  if (typeof value !== "string" || !URL.canParse(value)) return null;
  const url = new URL(value);
  return url.host + url.pathname.replace(/\/+$/, "");
}

function linksTo(record: any, page: string): boolean {
  const facets = Array.isArray(record?.facets) ? record.facets : [];
  return [
    record?.embed?.external?.uri,
    record?.embed?.media?.external?.uri,
    ...facets.flatMap((facet: any) =>
      Array.isArray(facet?.features) ? facet.features.map((feature: any) => feature?.uri) : [],
    ),
  ].some((uri) => pageKey(uri) === page);
}

function toPost(view: any, linked: 0 | 1): Post | null {
  const { author, record } = view ?? {};
  if (parseAtUri(view?.uri)?.collection !== POST || !isDid(author?.did)) return null;
  const labels = [...(view.labels ?? []), ...(author.labels ?? [])];
  if (labels.some((label: any) => !label?.neg && UNWANTED.has(label?.val))) return null;
  const created = Date.parse(String(record?.createdAt));
  if (Number.isNaN(created)) return null;
  return {
    uri: view.uri,
    did: author.did,
    handle: author.handle && author.handle !== "handle.invalid" ? String(author.handle) : null,
    parent: parseAtUri(record.reply?.parent?.uri)?.uri ?? null,
    text: typeof record.text === "string" ? record.text.trim() : "",
    created_at: new Date(Math.min(created, Date.now())).toISOString(),
    linked,
    likes: Number(view.likeCount) || 0,
    reposts: Number(view.repostCount) || 0,
  };
}

/** The index matches addresses exactly, so ask with and without the last slash. */
async function findLinks(index: string, subject: string): Promise<string[]> {
  const bare = subject.replace(/\/+$/, "");
  const accept = { accept: "application/json" };
  const sources: { target: string; source: string }[] = [];
  for (const target of [bare, `${bare}/`]) {
    // A link can be a preview card or part of the text. The index knows which there are.
    const all = await getJson(`${index}/links/all?${new URLSearchParams({ target })}`, accept);
    for (const path of Object.keys(all.links?.[POST] ?? {})) {
      sources.push({ target, source: `${POST}:${path.replace(/^\./, "")}` });
    }
  }
  const found = new Set<string>();
  for (const { target, source } of sources.slice(0, MAX_SOURCES)) {
    const query = new URLSearchParams({ subject: target, source, limit: "100" });
    const page = await getJson(
      `${index}/xrpc/blue.microcosm.links.getBacklinks?${query}`,
      accept,
    );
    for (const r of page.records ?? []) {
      const at = parseAtUri(`at://${r.did}/${r.collection}/${r.rkey}`);
      if (at?.collection === POST) found.add(at.uri);
    }
  }
  // Record keys start with the time, so this keeps the newest.
  const key = (uri: string) => uri.slice(uri.lastIndexOf("/") + 1);
  return [...found].sort((a, b) => (key(a) < key(b) ? 1 : -1)).slice(0, MAX_POSTS);
}

export async function findPosts(index: string, bluesky: string, subject: string): Promise<Post[]> {
  const uris = await findLinks(index, subject);
  const posts = new Map<string, Post>();
  const page = pageKey(subject)!;

  const busy: { uri: string; replies: number }[] = [];
  const perPerson = new Map<string, number>();
  for (let i = 0; i < uris.length; i += POSTS_PER_REQUEST) {
    const query = new URLSearchParams(
      uris.slice(i, i + POSTS_PER_REQUEST).map((uri) => ["uris", uri]),
    );
    const body = await getJson(`${bluesky}/xrpc/app.bsky.feed.getPosts?${query}`, {}, MAX_THREAD_BYTES);
    for (const view of body.posts ?? []) {
      const post = linksTo(view?.record, page) ? toPost(view, 1) : null;
      if (!post) continue;
      const count = (perPerson.get(post.did) ?? 0) + 1;
      if (count > MAX_LINKS_PER_PERSON) continue;
      perPerson.set(post.did, count);
      posts.set(post.uri, post);
      if (view.replyCount > 0) busy.push({ uri: post.uri, replies: view.replyCount });
    }
  }

  let replies = 0;
  const collect = (nodes: any, hidden: Set<string>) => {
    for (const node of Array.isArray(nodes) ? nodes : []) {
      const post = hidden.has(node?.post?.uri) ? null : toPost(node?.post, 0);
      if (!post || replies >= MAX_REPLIES) continue;
      if (!posts.has(post.uri)) {
        posts.set(post.uri, post);
        replies++;
      }
      collect(node.replies, hidden);
    }
  };
  busy.sort((a, b) => b.replies - a.replies);
  for (const { uri } of busy.slice(0, MAX_THREADS)) {
    const query = new URLSearchParams({ uri, depth: "6", parentHeight: "0" });
    const body = await getJson(
      `${bluesky}/xrpc/app.bsky.feed.getPostThread?${query}`,
      {},
      MAX_THREAD_BYTES,
    );
    // Replies that the person who started the thread has hidden.
    collect(body.thread?.replies, new Set(body.threadgate?.record?.hiddenReplies ?? []));
  }
  return [...posts.values()];
}
