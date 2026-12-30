/** Runs the real Worker in workerd against a pretend network. */
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { after, before, beforeEach, test } from "node:test";
import { build } from "esbuild";
import { Miniflare, Response } from "miniflare";

const did = (c) => `did:plc:${c.repeat(24)}`;
const OWNER = did("b");
const ALICE = did("c");
const MALLORY = did("d");
const COLLECTION = "im.byk.comment";
const DECISIONS = "im.byk.commentDecision";
const PAGE = "https://byk.im/posts/hello/";

let mf, net;

async function network(request) {
  const url = new URL(request.url);
  net.calls.push(url.href);
  if (net.down.has(url.hostname)) return new Response("oops", { status: 503 });
  if (url.hostname === "plc.directory") {
    const id = url.pathname.slice(1);
    const account = net.accounts[id];
    if (!account) return new Response("{}", { status: 404 });
    return Response.json({
      id,
      alsoKnownAs: [`at://${account.handle}`],
      service: [
        { id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: account.pds ?? "https://pds.example" },
      ],
    });
  }
  if (url.hostname === "cloudflare-dns.com") {
    const name = url.searchParams.get("name").replace("_atproto.", "");
    return Response.json(net.dns[name] ? { Answer: [{ data: `"did=${net.dns[name]}"` }] } : {});
  }
  if (url.hostname === "pds.example") {
    const q = url.searchParams;
    if (url.pathname.endsWith("listRecords")) {
      const prefix = `at://${q.get("repo")}/${q.get("collection")}/`;
      return Response.json({
        records: Object.entries(net.records)
          .filter(([uri]) => uri.startsWith(prefix))
          .map(([uri, value]) => ({ uri, value })),
      });
    }
    const value = net.records[`at://${q.get("repo")}/${q.get("collection")}/${q.get("rkey")}`];
    return value
      ? Response.json({ cid: `cid-of-${q.get("rkey")}`, value })
      : Response.json({ error: "RecordNotFound" }, { status: 400 });
  }
  if (url.hostname === "index.example") {
    if (url.pathname === "/links/all") {
      const paths = Object.keys(net.shares[url.searchParams.get("target")] ?? {});
      return Response.json({
        links: paths.length
          ? { "app.bsky.feed.post": Object.fromEntries(paths.map((p) => [`.${p}`, { records: 1, distinct_dids: 1 }])) }
          : {},
      });
    }
    const [collection, path] = url.searchParams.get("source").split(/:(.*)/);
    if (collection === COLLECTION) return Response.json({ records: net.backlinks });
    const uris = net.shares[url.searchParams.get("subject")]?.[path] ?? [];
    return Response.json({
      records: uris.map((uri) => {
        const [, , d, c, rkey] = uri.split("/");
        return { did: d, collection: c, rkey };
      }),
    });
  }
  if (url.hostname === "bluesky.example") {
    if (url.pathname.endsWith("getPosts")) {
      const uris = url.searchParams.getAll("uris");
      assert.ok(uris.length <= 25);
      return Response.json({ posts: uris.map((uri) => net.posts[uri]).filter(Boolean) });
    }
    return Response.json(net.threads[url.searchParams.get("uri")]);
  }
  if (url.hostname === "notify.example") {
    net.notified.push(await request.text());
    return new Response("ok");
  }
  if (url.hostname === "byk.im") {
    return new Response(null, { status: url.pathname === "/posts/hello/" ? 200 : 404 });
  }
  if (url.hostname === "photos.byk.im") return new Response("a share page");
  return new Response(null, { status: 404 });
}

before(async () => {
  const { outputFiles } = await build({
    entryPoints: ["src/worker.ts"], bundle: true, format: "esm", write: false, target: "es2022",
  });
  mf = new Miniflare({
    modules: true,
    script: outputFiles[0].text,
    compatibilityDate: "2026-08-01",
    d1Databases: ["DB"],
    bindings: {
      OWNER_DID: OWNER,
      SITES: "https://byk.im, https://photos.byk.im",
      COLLECTION,
      DECISIONS,
      BACKLINKS_URL: "https://index.example",
      BLUESKY_URL: "https://bluesky.example",
      NOTIFY_URL: "https://notify.example/x",
    },
    outboundService: network,
  });
  const db = await mf.getD1Database("DB");
  for (const file of (await readdir("migrations")).sort()) {
    const sql = (await readFile(`migrations/${file}`, "utf8")).replace(/--.*$/gm, "");
    for (const statement of sql.split(";")) if (statement.trim()) await db.prepare(statement).run();
  }
});
after(() => mf.dispose());

beforeEach(async () => {
  net = {
    calls: [], notified: [], backlinks: [], shares: {}, posts: {}, threads: {}, records: {}, down: new Set(),
    accounts: {
      [OWNER]: { handle: "byk.im" },
      [ALICE]: { handle: "alice.example" },
      [MALLORY]: { handle: "byk.im" }, // claims someone else's name
    },
    dns: { "byk.im": OWNER, "alice.example": ALICE },
  };
  const db = await mf.getD1Database("DB");
  for (const t of ["comments", "decisions", "rejected", "synced", "posts", "shared"]) await db.exec(`DELETE FROM ${t}`);
});

let n = 0;
function comment(author, extra = {}) {
  const uri = `at://${author}/${COLLECTION}/c${n++}`;
  net.records[uri] = { $type: COLLECTION, subject: PAGE, text: "Hello", createdAt: "2026-12-29T18:00:00Z", ...extra };
  return uri;
}
function decide(action, target, author = OWNER) {
  const uri = `at://${author}/${DECISIONS}/d${n++}`;
  net.records[uri] = { action, target };
  return uri;
}
async function call(path, uri) {
  const res = await mf.dispatchFetch(`https://comments.byk.im${path}`, uri && { method: "POST", body: JSON.stringify({ uri }) });
  return { status: res.status, body: await res.json() };
}
const show = async (page = PAGE) => (await call(`/comments?subject=${encodeURIComponent(page)}`)).body;
const until = async (check) => {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail("timed out");
};
const cron = async () => {
  const worker = await mf.getWorker();
  await worker.scheduled({ cron: "*/30 * * * *" });
};

test("a first comment waits, then approval covers the person", async () => {
  assert.equal((await call("/comments", comment(ALICE))).body.status, "pending");
  assert.deepEqual([(await show()).comments.length, (await show()).pending], [0, 1]);
  assert.match(net.notified[0], /alice\.example/);

  assert.equal((await call("/decisions", decide("trust", ALICE))).status, 200);
  assert.equal((await show()).comments[0].handle, "alice.example");
  assert.equal((await call("/comments", comment(ALICE))).body.status, "shown");
  assert.equal(net.notified.length, 1);
});

test("the queue lists settings and decisions side by side", async () => {
  await call("/comments", comment(MALLORY));
  await call("/decisions", decide("trust", ALICE));
  const { body } = await call("/queue");
  assert.equal(body.decisionCollection, DECISIONS);
  assert.equal(body.decisions[0].action, "trust");
  assert.equal(body.pending[0].did, MALLORY);
});

test("the owner's own comments appear at once", async () => {
  assert.equal((await call("/comments", comment(OWNER))).body.status, "shown");
});

test("nobody but the owner can moderate", async () => {
  await call("/comments", comment(MALLORY));
  assert.equal((await call("/decisions", decide("trust", MALLORY, MALLORY))).status, 403);
  // Claiming a decision that is not in the owner's account does nothing.
  await call("/decisions", `at://${OWNER}/${DECISIONS}/madeup`);
  assert.equal((await show()).comments.length, 0);
});

test("a stolen handle is not displayed", async () => {
  await call("/comments", comment(MALLORY));
  await call("/decisions", decide("trust", MALLORY));
  assert.equal((await show()).comments[0].handle, null);
});

test("text comes from the author's account, never from the request", async () => {
  const uri = `at://${ALICE}/${COLLECTION}/neverposted`;
  assert.equal((await call("/comments", uri)).body.status, "gone");
  assert.equal((await show()).pending, 0);
});

test("block beats approval, hide affects one comment, undo restores", async () => {
  const first = comment(ALICE);
  await call("/comments", first);
  await call("/comments", comment(ALICE));
  await call("/decisions", decide("trust", ALICE));
  await call("/decisions", decide("hide", first));
  assert.equal((await show()).comments.length, 1);
  const block = decide("block", ALICE);
  await call("/decisions", block);
  assert.equal((await show()).comments.length, 0);
  delete net.records[block];
  await call("/decisions", block);
  assert.equal((await show()).comments.length, 1);
});

test("bad comments are refused", async () => {
  const cases = {
    "another site": { subject: "https://evil.example/" },
    "lookalike site": { subject: "https://byk.im.evil.example/" },
    "missing page": { subject: "https://byk.im/nope/" },
    "not canonical": { subject: `${PAGE}?utm=1` },
    empty: { text: "   " },
    "too long": { text: "x".repeat(1001) },
    "too many bytes": { text: "👩‍🚀".repeat(400) },
    "no date": { createdAt: "yesterday-ish" },
    "text is not text": { text: { a: 1 } },
  };
  for (const [name, extra] of Object.entries(cases)) {
    assert.equal((await call("/comments", comment(ALICE, extra))).status, 400, name);
  }
  for (const uri of ["", "nonsense", `at://${ALICE}/app.bsky.feed.post/x`, "at://did:web:localhost:8080/im.byk.comment/x"]) {
    assert.equal((await call("/comments", uri || " ")).status, 400, uri);
  }
});

test("one stranger cannot fill the queue", async () => {
  for (let i = 0; i < 5; i++) await call("/comments", comment(ALICE));
  assert.equal((await call("/comments", comment(ALICE))).status, 429);
});

test("deleting from the account removes it here", async () => {
  const uri = comment(OWNER);
  await call("/comments", uri);
  delete net.records[uri];
  assert.equal((await call("/comments", uri)).body.status, "gone");
  assert.equal((await show()).comments.length, 0);
});

test("the schedule catches edits, deletions and quiet decisions", async () => {
  const [edited, deleted] = [comment(ALICE), comment(ALICE)];
  await call("/comments", edited);
  await call("/comments", deleted);
  decide("trust", ALICE);
  net.records[edited].text = "Edited";
  delete net.records[deleted];
  await cron();
  await until(async () => (await show()).comments[0]?.text === "Edited");
  assert.equal((await show()).comments.length, 1);
});

test("an unreachable server changes nothing", async () => {
  await call("/comments", comment(ALICE));
  await call("/decisions", decide("trust", ALICE));
  net.down.add("pds.example");
  await cron();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((await show()).comments.length, 1);
});

test("comments made elsewhere are found, and junk is only read once", async () => {
  const junk = comment(ALICE, { text: "" });
  const good = comment(OWNER);
  net.backlinks = [junk, good].map((uri) => {
    const [, , d, collection, rkey] = uri.split("/");
    return { did: d, collection, rkey };
  });
  await show();
  await until(async () => (await show()).comments.length === 1);
  const db = await mf.getD1Database("DB");
  assert.equal((await db.prepare("SELECT uri FROM rejected").first("uri")), junk);
});

test("counts cover one album and only what is shown", async () => {
  const album = "https://photos.byk.im/trip";
  for (const subject of [`${album}/aaa`, `${album}/aaa`, `${album}/bbb`, album, `${album}-2/ccc`]) {
    assert.equal((await call("/comments", comment(OWNER, { subject }))).body.status, "shown");
  }
  await call("/comments", comment(ALICE, { subject: `${album}/bbb` })); // still pending
  const { body } = await call(`/counts?under=${encodeURIComponent(`${album}/`)}`);
  assert.deepEqual(body, { [`${album}/aaa`]: 2, [`${album}/bbb`]: 1 });
  assert.equal((await call("/counts?under=https://evil.example/")).status, 400);
});

test("comments are kept apart by page and closed to unknown sites", async () => {
  await call("/comments", comment(OWNER));
  assert.equal((await show("https://photos.byk.im/p/1/")).comments.length, 0);
  assert.equal((await call("/comments?subject=https://evil.example/")).status, 400);
});

const CARD = "embed.external.uri";
const TEXT_LINK = "facets[].features[app.bsky.richtext.facet#link].uri";
function post(author, extra = {}, record = {}) {
  const uri = `at://${author}/app.bsky.feed.post/p${String(n++).padStart(5, "0")}`;
  net.posts[uri] = {
    uri,
    author: { did: author, handle: net.accounts[author].handle },
    record: { text: "Worth a read", createdAt: "2026-12-29T18:00:00Z", embed: { external: { uri: PAGE } }, ...record },
    likeCount: 0, repostCount: 0, replyCount: 0, ...extra,
  };
  return uri;
}
const share = (path, ...uris) => { net.shares[PAGE] = { ...net.shares[PAGE], [path]: uris }; };
/** Visit the page as though its last check for Bluesky posts were long ago. */
async function visit() {
  const db = await mf.getD1Database("DB");
  await db.exec("UPDATE shared SET at = 1");
  const asked = net.calls.length;
  await show();
  await until(async () => (await db.prepare("SELECT at FROM shared WHERE at > 1").first()) !== null);
  await until(() => net.calls.slice(asked).some((c) => c.includes("/links/all")));
  let calls;
  do {
    calls = net.calls.length;
    await new Promise((r) => setTimeout(r, 100));
  } while (calls !== net.calls.length);
  return show();
}

test("Bluesky posts wait for approval while their likes count", async () => {
  share(CARD, post(ALICE, { likeCount: 7, repostCount: 2 }));
  let page = await visit();
  assert.deepEqual(page.bluesky, { likes: 7, reposts: 2, posts: [] });
  assert.equal(page.pending, 1);
  assert.match(net.notified[0], /alice\.example on Bluesky/);
  assert.equal((await call("/queue")).body.pending[0].text, "Worth a read");

  await call("/decisions", decide("trust", ALICE));
  page = await show();
  assert.deepEqual([page.pending, page.bluesky.posts.length, page.bluesky.posts[0].likes], [0, 1, 7]);
  assert.equal(page.comments.length, 0);
  assert.equal((await call(`/counts?under=${encodeURIComponent("https://byk.im/posts/")}`)).body[PAGE], 1);
  await visit();
  assert.equal(net.notified.length, 1);
});

test("links in the text and without the last slash are found, and each post counts once", async () => {
  const both = post(OWNER, { likeCount: 3 }, {
    facets: [{ features: [{ $type: "app.bsky.richtext.facet#link", uri: PAGE }] }],
  });
  share(CARD, both);
  share(TEXT_LINK, both);
  const bare = PAGE.slice(0, -1);
  net.shares[bare] = { [CARD]: [post(OWNER, { likeCount: 1 }, { embed: { external: { uri: bare } } })] };
  const { bluesky } = await visit();
  assert.deepEqual([bluesky.likes, bluesky.posts.length], [4, 2]);
});

test("replies come along, except ones the thread's author hid", async () => {
  const root = post(OWNER, { replyCount: 3, likeCount: 1 });
  share(CARD, root);
  const reply = (author, parent, text) => net.posts[post(author, { likeCount: 50 }, { text, embed: undefined, reply: { parent: { uri: parent } } })];
  const first = reply(ALICE, root, "Agreed");
  const nested = reply(OWNER, first.uri, "Thanks");
  const hidden = reply(MALLORY, root, "Buy pills");
  net.threads[root] = {
    thread: { replies: [{ post: first, replies: [{ post: nested }] }, { post: hidden }, { notFound: true }] },
    threadgate: { record: { hiddenReplies: [hidden.uri] } },
  };
  let page = await visit();
  assert.deepEqual([page.pending, page.bluesky.posts.length], [1, 2]);
  assert.equal(page.bluesky.likes, 1, "likes on replies are not likes for the page");
  await call("/decisions", decide("trust", ALICE));
  page = await show();
  assert.equal(page.bluesky.posts.find((p) => p.uri === nested.uri).parent, first.uri);
});

test("moderated, signed-in-only and unrelated posts are left out", async () => {
  share(
    CARD,
    post(ALICE, { likeCount: 1, labels: [{ val: "spam" }] }),
    post(ALICE, { likeCount: 1, author: { did: ALICE, handle: "alice.example", labels: [{ val: "!no-unauthenticated" }] } }),
    post(ALICE, { likeCount: 1 }, { embed: { external: { uri: "https://byk.im/posts/other/" } } }),
    post(ALICE, { likeCount: 1 }, { embed: { external: { uri: `${PAGE}?utm_source=x` } } }),
  );
  const { pending, bluesky } = await visit();
  assert.deepEqual([pending, bluesky.likes], [1, 1]);
});

test("hiding one Bluesky post takes its likes with it", async () => {
  const uri = post(ALICE, { likeCount: 9 });
  share(CARD, uri);
  await visit();
  assert.equal((await call("/decisions", decide("hide", uri))).status, 200);
  const { pending, bluesky } = await show();
  assert.deepEqual([pending, bluesky.likes], [0, 0]);
  assert.equal((await call("/queue")).body.decisions[0].text, "Worth a read");
});

test("deleted posts go, new likes arrive, and an outage changes nothing", async () => {
  const [kept, deleted] = [post(OWNER, { likeCount: 1 }), post(OWNER)];
  share(CARD, kept, deleted);
  assert.equal((await visit()).bluesky.posts.length, 2);
  net.down.add("bluesky.example");
  assert.equal((await visit()).bluesky.posts.length, 2);
  net.down.clear();
  delete net.posts[deleted];
  net.posts[kept].likeCount = 5;
  const { bluesky } = await visit();
  assert.deepEqual([bluesky.posts.length, bluesky.likes], [1, 5]);
});

test("one person cannot flood a page, and a visit stays within the request limit", async () => {
  const uris = Array.from({ length: 60 }, () => post(ALICE, { replyCount: 1 }));
  for (const uri of uris) net.threads[uri] = { thread: { replies: [] } };
  share(CARD, ...uris);
  net.calls = [];
  assert.equal((await visit()).pending, 5);
  assert.ok(net.calls.length <= 50, `${net.calls.length} requests`);
});

test("a reply names the version of the comment it answers", async () => {
  const first = comment(OWNER, { text: "👩‍🚀".repeat(300) });
  await call("/comments", first);
  const [shown] = (await show()).comments;
  assert.equal(shown.cid, `cid-of-${first.split("/").pop()}`);
  await call("/comments", comment(OWNER, { parent: { uri: first, cid: shown.cid } }));
  assert.equal((await show()).comments.find((c) => c.uri !== first).parent, first);
});
