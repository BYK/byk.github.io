/** Runs the real Worker in workerd against a pretend network. */
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { createHash, generateKeyPairSync, sign as signWith } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import { build } from "esbuild";
import { Miniflare, Response } from "miniflare";
import { p256 } from "@noble/curves/nist.js";
import { secp256k1 } from "@noble/curves/secp256k1.js";

const did = (c) => `did:plc:${c.repeat(24)}`;
const OWNER = did("b");
const ALICE = did("c");
const MALLORY = did("d");
const COLLECTION = "garden.msg.post";
const OVERRIDES = "garden.msg.override";
const NOTE = "at.margin.note";
const DECISIONS = "im.byk.commentDecision";
const PAGE = "https://byk.im/posts/hello/";
const ALBUM = "https://photos.byk.im/trip";
const PHOTO = `${ALBUM}/aaa`;
const PHOTOS = `at://${OWNER}/site.standard.publication/photos`;
const POST_DOC = `at://${OWNER}/site.standard.document/hello`;
const ALBUM_DOC = `at://${OWNER}/site.standard.document/trip`;
const PHOTO_DOC = `at://${OWNER}/site.standard.document/trip-aaa`;

let mf, net;

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
function newKeys(alg = "Ed25519") {
  const [curve, hash] = { ES256: ["P-256", "sha256"], ES384: ["P-384", "sha384"] }[alg] ?? [];
  const { publicKey, privateKey } = curve ? generateKeyPairSync("ec", { namedCurve: curve }) : generateKeyPairSync("ed25519");
  return {
    jwk: publicKey.export({ format: "jwk" }),
    sign(header, claims) {
      const body = `${b64({ alg, ...header })}.${b64(claims)}`;
      return `${body}.${signWith(hash ?? null, Buffer.from(body), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
    },
  };
}

const CURVES = { ES256K: { curve: secp256k1, prefix: [0xe7, 0x01] }, ES256: { curve: p256, prefix: [0x80, 0x24] } };
const keyOf = (author, alg) => createHash("sha256").update(alg + author).digest();
function multikey(author, alg) {
  const { curve, prefix } = CURVES[alg];
  let value = BigInt(`0x${Buffer.from([...prefix, ...curve.getPublicKey(keyOf(author, alg))]).toString("hex")}`);
  let text = "";
  for (; value; value /= 58n) text = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"[value % 58n] + text;
  return `z${text}`;
}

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
      verificationMethod: [
        { id: `${id}#atproto`, type: "Multikey", controller: id, publicKeyMultibase: multikey(id, account.alg ?? "ES256K") },
      ],
      service: [
        { id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: account.pds ?? "https://pds.example" },
      ],
    });
  }
  if (url.hostname === "cloudflare-dns.com") {
    const asked = url.searchParams.get("name");
    if (net.lookups[asked]) return Response.json({ Answer: net.lookups[asked] });
    const name = asked.replace("_atproto.", "");
    return Response.json(net.dns[name] ? { Answer: [{ data: `"did=${net.dns[name]}"` }] } : {});
  }
  if (url.hostname === "issuer.example") {
    if (url.pathname === "/keys") return Response.json({ keys: [net.issuerKey.jwk] });
    return Response.json({ issuer: "https://issuer.example", jwks_uri: "https://issuer.example/keys" });
  }
  if (url.hostname === "oauth2.googleapis.com" || url.hostname === "login.microsoftonline.com") {
    const form = new URLSearchParams(await request.text());
    assert.equal(form.get("client_secret"), "shh");
    assert.equal(createHash("sha256").update(form.get("code_verifier")).digest("base64url"), net.flow.get("code_challenge"));
    const claims = { aud: "id", nonce: net.flow.get("nonce"), exp: Date.now() / 1000 + 60, ...net.account };
    return Response.json({ id_token: ["", JSON.stringify(claims), ""].map((p) => Buffer.from(p || "{}").toString("base64url")).join(".") });
  }
  if (url.hostname === "app.loops.so") {
    assert.equal(request.headers.get("authorization"), "Bearer loops");
    if (net.loopsDown) return new Response("down", { status: 503 });
    if (url.pathname === "/api/v1/contacts/update") {
      assert.equal(request.method, "PUT");
      const contact = await request.json();
      net.contacts[contact.email] = { optInStatus: null, ...net.contacts[contact.email], ...contact };
      return Response.json({ success: true });
    }
    if (url.pathname === "/api/v1/contacts/find") return Response.json([net.contacts[url.searchParams.get("email")]]);
    net.emails.push(await request.json());
    return Response.json({ success: true });
  }
  if (url.hostname === "gravatar.example") {
    return net.gravatars.includes(url.pathname.slice(1))
      ? new Response("face", { headers: { "content-type": "image/jpeg" } })
      : new Response(null, { status: 404 });
  }
  if (url.hostname === "auth.example" || (url.hostname === "pds.example" && request.method === "POST")) {
    return account(url, request);
  }
  if (url.hostname === "pds.example") {
    if (url.pathname.endsWith("oauth-protected-resource")) {
      return Response.json({ authorization_servers: ["https://auth.example"] });
    }
    const q = url.searchParams;
    if (url.pathname.endsWith("listRecords")) {
      const prefix = `at://${q.get("repo")}/${q.get("collection")}/`;
      return Response.json({
        records: Object.entries(net.records)
          .filter(([uri]) => uri.startsWith(prefix))
          .map(([uri, value]) => ({ uri, value })),
      });
    }
    if (url.pathname.endsWith("getBlob")) {
      return new Response("original", { headers: { "content-type": net.blobType } });
    }
    const value = net.records[`at://${q.get("repo")}/${q.get("collection")}/${q.get("rkey")}`];
    return value
      ? Response.json({ value })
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
    if (collection.startsWith("at.margin.")) assert.equal(path, "target.source");
    if (collection === "at.margin.annotation") return Response.json({ records: [] });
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
  if (url.hostname === "avatars.example") return new Response("small", { headers: { "content-type": "image/jpeg" } });
  if (url.hostname === "notify.example") {
    net.notified.push(await request.text());
    return new Response("ok");
  }
  const page = net.pages[url.origin + url.pathname];
  if (page) return new Response(page, { headers: { "content-type": "text/html" } });
  if (url.pathname.endsWith("preview.jpg")) return new Response("jpeg", { headers: { "content-type": "image/jpeg" } });
  return new Response(null, { status: 404 });
}

/** The owner's account server, which insists on a fresh nonce and on tokens being used once. */
async function account(url, request) {
  if (url.pathname.endsWith("oauth-authorization-server")) {
    return Response.json({
      issuer: "https://auth.example",
      authorization_endpoint: "https://auth.example/authorize",
      token_endpoint: "https://auth.example/token",
      pushed_authorization_request_endpoint: "https://auth.example/par",
    });
  }
  const read = (jwt) => JSON.parse(Buffer.from(jwt.split(".")[1], "base64url"));
  const headers = { "dpop-nonce": "n1" };
  const proof = read(request.headers.get("dpop"));
  assert.deepEqual([proof.htm, proof.htu], ["POST", url.href]);
  if (proof.nonce !== "n1") return Response.json({ error: "use_dpop_nonce" }, { status: 400, headers });
  if (url.hostname === "auth.example") {
    const form = new URLSearchParams(await request.text());
    assert.equal(read(form.get("client_assertion")).aud, "https://auth.example");
    if (url.pathname === "/par") {
      net.pushed = form;
      return Response.json({ request_uri: "urn:1" }, { status: 201, headers });
    }
    const refresh = form.get("refresh_token");
    if (refresh && refresh !== `refresh-${net.tokens}`) {
      return Response.json({ error: "invalid_grant" }, { status: 400, headers });
    }
    net.tokens++;
    return Response.json(
      {
        sub: net.signedIn, token_type: "DPoP", expires_in: 3600,
        access_token: `access-${net.tokens}`, refresh_token: `refresh-${net.tokens}`,
      },
      { headers },
    );
  }
  assert.equal(request.headers.get("authorization"), `DPoP access-${net.tokens}`);
  if (url.pathname.endsWith("uploadBlob")) {
    return Response.json({ blob: { $type: "blob", mimeType: request.headers.get("content-type") } }, { headers });
  }
  const { repo, collection, rkey, record } = await request.json();
  const uri = `at://${repo}/${collection}/${rkey}`;
  if (url.pathname.endsWith("putRecord")) net.records[uri] = record;
  else delete net.records[uri];
  net.writes.push(uri);
  return Response.json({ uri }, { headers });
}

function html(thread, record, title = "Trip &#38; back") {
  return `<!doctype html><title>${title}</title>
    <link rel="site.standard.publication" href="${PHOTOS}">
    <link rel="site.standard.document" href="${thread}">
    ${record ? `<meta name="site-comments:record" content="${record}">` : ""}
    <meta property="og:title" content="${title}">
    <meta property="og:description" content="2 photos">
    <meta property="og:image" content="${ALBUM}/aaa/preview.jpg">
    <p>Hello`;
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
      OVERRIDES,
      DECISIONS,
      NOTES: `${NOTE}, at.margin.annotation`,
      MODERATION_URL: "https://byk.im/comments/",
      BACKLINKS_URL: "https://index.example",
      BLUESKY_URL: "https://bluesky.example",
      AVATARS_URL: "https://avatars.example",
      NOTIFY_URL: "https://notify.example/x",
      ORIGIN: "https://comments.byk.im",
      GRAVATAR_URL: "https://gravatar.example",
      LOOPS_API_KEY: "loops",
      LOOPS_TEMPLATE: "template",
      LOOPS_SIGNUP_TEMPLATE: "signup-template",
      GOOGLE_CLIENT_ID: "id",
      GOOGLE_CLIENT_SECRET: "shh",
      MICROSOFT_CLIENT_ID: "id",
      MICROSOFT_CLIENT_SECRET: "shh",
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
    lookups: {}, emails: [], contacts: {}, gravatars: [], issuerKey: newKeys(), account: {}, flow: null,
    calls: [], notified: [], backlinks: [], shares: {}, posts: {}, threads: {}, down: new Set(),
    accounts: {
      [OWNER]: { handle: "byk.im" },
      [ALICE]: { handle: "alice.example" },
      [MALLORY]: { handle: "byk.im" }, // claims someone else's name
    },
    blobType: "image/png", records: {}, writes: [], tokens: 0, signedIn: OWNER,
    pages: {
      [PAGE]: html(POST_DOC),
      [ALBUM]: html(ALBUM_DOC, "always"),
      [PHOTO]: html(PHOTO_DOC, "commented"),
    },
    dns: { "byk.im": OWNER, "alice.example": ALICE },
  };
  const db = await mf.getD1Database("DB");
  for (const t of ["comments", "decisions", "rejected", "synced", "documents", "oauth", "posts", "shared", "people", "tokens", "links"]) await db.exec(`DELETE FROM ${t}`);
});

let n = 0;
function comment(author, extra = {}) {
  const uri = `at://${author}/${COLLECTION}/c${n++}`;
  net.records[uri] = { $type: COLLECTION, thread: POST_DOC, textContent: "Hello", createdAt: "2026-12-29T18:00:00Z", ...extra };
  return uri;
}
function decide(action, target, author = OWNER) {
  const hide = action === "hide" && target.startsWith("at:");
  const uri = `at://${author}/${hide ? OVERRIDES : DECISIONS}/d${n++}`;
  net.records[uri] = { action, [hide ? "subject" : "target"]: target };
  return uri;
}
async function call(path, uri, page = PAGE) {
  const res = await mf.dispatchFetch(`https://comments.byk.im${path}`, uri && { method: "POST", body: JSON.stringify({ uri, page }) });
  return { status: res.status, body: await res.json() };
}
const show = async (subject = PAGE, thread = POST_DOC) =>
  (await call(`/comments?${new URLSearchParams({ subject, thread })}`)).body;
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
  net.pages["https://byk.im/posts/other/"] = html(`${POST_DOC}2`);
  // Before anything makes this document known.
  for (const page of ["https://evil.example/", "https://byk.im.evil.example/", "https://byk.im/nope/", `${PAGE}?utm=1`, undefined, 7]) {
    assert.equal((await call("/comments", comment(ALICE), page ?? null)).status, 400, String(page));
  }
  const cases = {
    "no document": { thread: undefined },
    "someone else's document": { thread: POST_DOC.replace(OWNER, ALICE) },
    "another page's document": { thread: `${POST_DOC}2` },
    "not a document": { thread: PHOTOS },
    empty: { textContent: "   " },
    "too long": { textContent: "x".repeat(3001) },
    "no date": { createdAt: "yesterday-ish" },
    "text is not text": { textContent: { a: 1 } },
  };
  for (const [name, extra] of Object.entries(cases)) {
    assert.equal((await call("/comments", comment(ALICE, extra))).status, 400, name);
  }
  for (const uri of ["", "nonsense", `at://${ALICE}/app.bsky.feed.post/x`, "at://did:web:localhost:8080/garden.msg.post/x"]) {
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
  net.records[edited].textContent = "Edited";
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
  const junk = comment(ALICE, { textContent: "" });
  const good = comment(OWNER);
  net.backlinks = [junk, good].map((uri) => {
    const [, , d, collection, rkey] = uri.split("/");
    return { did: d, collection, rkey };
  });
  await show();
  await until(async () => (await show()).comments.length === 1);
  const asked = new URL(net.calls.find((c) => c.includes("index.example"))).searchParams;
  assert.deepEqual([asked.get("subject"), asked.get("source")], [POST_DOC, `${COLLECTION}:thread`]);
  const db = await mf.getD1Database("DB");
  assert.equal((await db.prepare("SELECT uri FROM rejected").first("uri")), junk);
});

test("counts cover one album and only what is shown", async () => {
  const other = `${ALBUM}-2/ccc`;
  net.pages[other] = html(`${PHOTO_DOC}2`);
  const on = (author, thread, page) => call("/comments", comment(author, { thread }), page);
  await on(OWNER, PHOTO_DOC, PHOTO);
  await on(OWNER, PHOTO_DOC, PHOTO);
  await on(ALICE, PHOTO_DOC, PHOTO); // still pending
  await on(OWNER, ALBUM_DOC, ALBUM);
  assert.equal((await on(OWNER, `${PHOTO_DOC}2`, other)).body.status, "shown");
  const { body } = await call(`/counts?under=${encodeURIComponent(`${ALBUM}/`)}`);
  assert.deepEqual(body, { [PHOTO]: 2 });
  assert.equal((await show(ALBUM, ALBUM_DOC)).comments.length, 1);
  assert.equal((await call("/counts?under=https://evil.example/")).status, 400);
});

test("comments are kept apart by page and closed to unknown sites", async () => {
  await call("/comments", comment(OWNER));
  assert.equal((await show(ALBUM, ALBUM_DOC)).comments.length, 0);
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

test("a page is open when it names its document, and stays open through an outage", async () => {
  assert.equal((await show(ALBUM, ALBUM_DOC)).open, true);
  assert.equal((await show(PAGE, ALBUM_DOC)).open, false);
  assert.equal((await show(PHOTO, PHOTO_DOC.replace(OWNER, ALICE))).open, false);
  net.down.add("photos.byk.im");
  assert.equal((await show(ALBUM, ALBUM_DOC)).open, true);
  assert.equal((await show(PHOTO, PHOTO_DOC)).open, false);
});

const browse = (path, headers = {}) =>
  mf.dispatchFetch(`https://comments.byk.im${path}`, { headers, redirect: "manual" });
async function connect(change = (query) => query) {
  const start = await browse("/connect");
  const cookie = start.headers.get("set-cookie").split(";")[0];
  const query = { state: cookie.split("=")[1], iss: "https://auth.example", code: "c" };
  return { start, end: await browse(`/oauth/callback?${new URLSearchParams(change(query))}`, { cookie }) };
}

test("the owner connects once, for documents only", async () => {
  const { start, end } = await connect();
  assert.equal(start.headers.get("location"), "https://auth.example/authorize?client_id=https%3A%2F%2Fcomments.byk.im%2Foauth%2Fclient-metadata.json&request_uri=urn%3A1");
  assert.equal(net.pushed.get("scope"), "atproto repo:site.standard.document blob:image/*");
  assert.equal(end.headers.get("location"), "https://byk.im/comments/");
  assert.equal((await call("/queue")).body.connected, true);
  const metadata = await (await browse("/oauth/client-metadata.json")).json();
  assert.deepEqual(Object.keys(metadata.jwks.keys[0]).sort(), ["alg", "crv", "kid", "kty", "use", "x", "y"]);
});

test("nobody else can connect", async () => {
  net.signedIn = MALLORY;
  assert.equal((await connect()).end.status, 403);
  net.signedIn = OWNER;
  assert.equal((await connect((q) => ({ ...q, iss: "https://evil.example" }))).end.status, 400);
  assert.equal((await connect((q) => ({ ...q, state: "guess" }))).end.status, 400);
  const start = await browse("/connect");
  const state = start.headers.get("set-cookie").split(";")[0].split("=")[1];
  assert.equal((await browse(`/oauth/callback?state=${state}&iss=https://auth.example&code=c`)).status, 400);
  assert.equal((await call("/queue")).body.connected, false);
});

test("an album is recorded when seen, a photo when it has a comment to show", async () => {
  await connect();
  await show(ALBUM, ALBUM_DOC);
  await until(() => net.records[ALBUM_DOC]);
  const { publishedAt, ...album } = net.records[ALBUM_DOC];
  assert.ok(Date.parse(publishedAt));
  assert.deepEqual(album, {
    $type: "site.standard.document", site: PHOTOS, path: "/trip", title: "Trip & back",
    description: "2 photos", coverImage: { $type: "blob", mimeType: "image/jpeg" },
  });

  await show(PHOTO, PHOTO_DOC);
  await call("/comments", comment(ALICE, { thread: PHOTO_DOC }), PHOTO);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(net.records[PHOTO_DOC], undefined);
  await call("/decisions", decide("trust", ALICE));
  await until(() => net.records[PHOTO_DOC]);
  await show();
  assert.equal(net.records[POST_DOC], undefined);
});

test("documents follow their pages, and only ours are ever deleted", async () => {
  await connect();
  await show(ALBUM, ALBUM_DOC);
  await until(() => net.records[ALBUM_DOC]);
  const { publishedAt } = net.records[ALBUM_DOC];
  const db = await mf.getD1Database("DB");
  await until(() => db.prepare("SELECT 1 FROM documents WHERE recorded = 1").first());
  const later = async () => {
    // Also long enough for the access token to have run out.
    await db.exec("UPDATE documents SET checked_at = 1");
    await db.exec("UPDATE oauth SET value = json_set(value, '$.expiresAt', 1) WHERE key = 'session'");
    await cron();
  };
  net.pages[ALBUM] = html(ALBUM_DOC, "always", "Longer trip");
  await later();
  await until(() => net.records[ALBUM_DOC].title === "Longer trip");
  assert.equal(net.records[ALBUM_DOC].publishedAt, publishedAt);
  assert.equal(net.tokens, 2);

  delete net.pages[ALBUM];
  await later();
  await until(() => !net.records[ALBUM_DOC]);

  await show();
  net.records[POST_DOC] = { title: "Written by the blog" };
  delete net.pages[PAGE];
  await later();
  await until(async () => !(await db.prepare("SELECT 1 FROM documents").first()));
  assert.ok(net.records[POST_DOC]);
});

test("an ended session asks the owner to connect again", async () => {
  await connect();
  net.tokens = 9;
  const db = await mf.getD1Database("DB");
  await db.exec("UPDATE oauth SET value = json_set(value, '$.expiresAt', 1) WHERE key = 'session'");
  await show(ALBUM, ALBUM_DOC);
  await until(async () => !(await call("/queue")).body.connected);
  assert.equal(net.writes.length, 0);
});

test("replies name the comment they answer", async () => {
  const first = comment(OWNER);
  await call("/comments", first);
  await call("/comments", comment(OWNER, { replyTo: first }));
  await call("/comments", comment(OWNER, { replyTo: `at://${ALICE}/app.bsky.feed.post/x` }));
  assert.deepEqual((await show()).comments.map((c) => c.parent), [null, first, null]);
});

const quoted = (extra = {}, source = PAGE) => ({
  source, selector: { type: "TextQuoteSelector", exact: "a passage", prefix: "this is ", suffix: " of it", ...extra },
});

test("a comment can be about a passage, and a broken one is about the page", async () => {
  const good = comment(OWNER, { target: quoted() });
  await call("/comments", good);
  const broken = [
    null, "x", { source: PAGE }, quoted({ exact: " " }), quoted({ exact: "x".repeat(3001) }), quoted({ type: "CssSelector" }),
    quoted({}, "https://evil.example/"),
  ];
  for (const target of broken) assert.equal((await call("/comments", comment(OWNER, { target }))).status, 200);
  const quotes = (await show()).comments.map((c) => c.quote);
  assert.deepEqual(quotes, [{ exact: "a passage", prefix: "this is ", suffix: " of it" }, ...broken.map(() => null)]);
  net.records[good].target = quoted({ exact: "another", prefix: 7 });
  await call("/comments", good);
  assert.deepEqual((await show()).comments[0].quote, { exact: "another", prefix: "", suffix: " of it" });
});

function note(author, extra = {}) {
  const uri = `at://${author}/${NOTE}/m${n++}`;
  net.records[uri] = {
    $type: NOTE, motivation: "commenting", createdAt: "2026-12-29T18:00:00Z",
    body: { value: "Noted", format: "text/plain" }, target: quoted(), ...extra,
  };
  return uri;
}

test("Margin notes on a page wait for approval like comments", async () => {
  const bare = PAGE.slice(0, -1);
  const uri = note(ALICE, { target: quoted({}, `${bare}?utm_source=x`) });
  const highlight = note(ALICE, { motivation: "highlighting", body: undefined });
  net.shares[bare] = { "target.source": [uri] };
  share("target.source", highlight);
  await show();
  await until(async () => (await show()).pending === 1);
  const [waiting] = (await call("/queue")).body.pending;
  assert.deepEqual([waiting.uri, waiting.text, waiting.quote.exact], [uri, "Noted", "a passage"]);

  await call("/decisions", decide("trust", ALICE));
  const reply = comment(OWNER, { replyTo: uri });
  await call("/comments", reply);
  const { comments } = await show();
  assert.equal(comments.find((c) => c.uri === reply).parent, uri);
  await call("/decisions", decide("hide", uri));
  assert.deepEqual((await show()).comments.map((c) => c.uri), [reply]);
});

test("a Margin note goes only where it says it is", async () => {
  await show();
  const elsewhere = note(OWNER, { target: quoted({}, "https://evil.example/") });
  assert.equal((await call("/comments", elsewhere)).status, 400);
  assert.equal((await call("/comments", note(OWNER))).body.status, "shown");
});

test("avatars pass through, for people who commented here only", async () => {
  // Pictures are cached, so each case needs its own person.
  const people = ["e", "f", "g", "h"].map(did);
  const [small, original, script, none] = people;
  for (const person of people) {
    net.accounts[person] = { handle: "x.example" };
    if (person !== none) net.records[`at://${person}/app.bsky.actor.profile/self`] = { avatar: { ref: { $link: "bafkreiabcdefgh" } } };
  }
  const get = async (person) => {
    const res = await browse(`/avatar/${person}`);
    return [res.status, res.headers.get("content-type"), await res.text()];
  };
  assert.equal((await get(small))[0], 404);
  for (const person of people) await call("/comments", comment(person));
  assert.deepEqual(await get(small), [200, "image/jpeg", "small"]);
  net.down.add("avatars.example");
  assert.deepEqual(await get(original), [200, "image/png", "original"]);
  net.blobType = "image/svg+xml";
  assert.equal((await get(script))[0], 404);
  assert.equal((await get(none))[0], 404);
  assert.equal((await get("nonsense"))[0], 404);
});

const send = async (path, body = {}, token) => {
  const res = await mf.dispatchFetch(`https://comments.byk.im${path}`, {
    method: "POST", body: JSON.stringify(body), headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  return { status: res.status, body: await res.json() };
};
const guest = (extra = {}, token) =>
  send("/email/comment", { page: PAGE, thread: POST_DOC, name: "Ann", email: "ann@mail.example", text: "Hi", ...extra }, token);
/** What the owner's browser does to see comments that aren't public. */
async function unlock(author = OWNER, hashOf = (s) => s) {
  const secret = "s".repeat(39) + n++;
  const uri = `at://${author}/${DECISIONS}/s${n++}`;
  net.records[uri] = {
    action: "session", createdAt: new Date().toISOString(),
    target: `sha256:${createHash("sha256").update(hashOf(secret)).digest("base64url")}`,
  };
  return { ...(await send("/owner", { uri, secret })), secret };
}
const queue = async (token) => {
  const res = await mf.dispatchFetch("https://comments.byk.im/queue", { headers: token ? { authorization: `Bearer ${token}` } : {} });
  return res.json();
};
const linkIn = (email) => new URL(email.dataVariables.link).hash.replace("#email-link=", "");
/** What a browser with the Email Verification Protocol sends. `change` breaks it in some way. */
async function proof(email, { evt = {}, kb = {}, issuer = net.issuerKey, holder = newKeys(), tokenFor = holder } = {}) {
  const { nonce } = await (await browse("/email/nonce")).json();
  const iat = Math.floor(Date.now() / 1000);
  const token = issuer.sign({ typ: "evt+jwt" }, { iss: "https://issuer.example", iat, email, email_verified: true, cnf: { jwk: tokenFor.jwk }, ...evt });
  const sd_hash = createHash("sha256").update(`${token}~`).digest("base64url");
  return { nonce, proof: `${token}~${holder.sign({ typ: "kb+jwt" }, { aud: "https://byk.im", iat, nonce, sd_hash, ...kb })}` };
}
const delegate = (domain) => {
  net.lookups[`_email-verification.${domain}`] = [{ type: 16, data: '"iss=issuer.example"' }];
};

test("a guest comment waits, privately, and its address is never shown", async () => {
  const { body } = await guest();
  assert.deepEqual([body.status, body.confirm, body.emailed], ["pending", "email", true]);
  assert.equal((await show()).pending, 1);
  assert.deepEqual((await queue()).pending, []);
  assert.equal((await unlock(MALLORY)).status, 403);
  assert.equal((await unlock(OWNER, () => "another secret")).status, 403);
  const { secret } = await unlock();
  const seen = await queue(secret);
  assert.deepEqual([seen.everything, seen.pending[0].name, seen.pending[0].text], [true, "Ann", "Hi"]);
  assert.doesNotMatch(JSON.stringify(seen), /mail\.example/);
  assert.equal((await queue("wrong")).everything, false);
  assert.doesNotMatch(JSON.stringify(net.emails), /Ann|Hi/);
});

test("an unconfirmed address is approved one comment at a time", async () => {
  const { uri } = (await guest()).body;
  const { secret } = await unlock();
  const [{ did: person }] = (await queue(secret)).pending;
  assert.equal((await call("/decisions", decide("trust", person))).status, 400);
  assert.equal((await call("/decisions", decide("show", uri))).status, 200);
  assert.deepEqual((await show()).comments.map((c) => [c.uri, c.name, c.handle]), [[uri, "Ann", null]]);
  assert.equal((await guest()).body.status, "pending");
  const hidden = `at://${OWNER}/${DECISIONS}/h${n++}`;
  net.records[hidden] = { action: "hide", target: uri };
  await call("/decisions", hidden);
  assert.equal((await show()).comments.length, 0);
  assert.deepEqual((await queue()).decisions, []);
  assert.equal((await queue(secret)).decisions.length, 2);
  await call("/decisions", decide("block", person));
  assert.equal((await guest()).body.status, "hidden");
});

test("the owner of an address claims what is theirs", async () => {
  const mine = (await guest()).body;
  const others = [(await guest({ text: "Also me" })).body.uri, (await guest({ text: "An impostor" })).body.uri];
  assert.equal(net.emails.length, 1, "one email a day");
  const link = linkIn(net.emails[0]);
  const { body } = await send("/email/confirm", { link, receipts: [mine.receipt, "nonsense"] });
  assert.deepEqual(body.others.map((c) => c.uri), others);
  assert.equal((await send("/email/confirm", { link })).status, 400);
  const { token, person } = body.session;
  assert.equal((await send("/email/claim", { mine: others })).status, 401);
  await send("/email/claim", { mine: [others[0]], notMine: [others[1]] }, token);

  await call("/decisions", decide("trust", person));
  assert.deepEqual((await show()).comments.map((c) => [c.text, c.did]), [["Hi", person], ["Also me", person]]);
  assert.equal((await guest({ email: undefined }, token)).body.status, "shown");
  assert.equal((await guest({ text: "Impostor again" })).body.status, "pending");
  assert.equal((await send("/email/delete", { uri: mine.uri }, "wrong")).status, 401);
  await send("/email/delete", { uri: mine.uri }, token);
  assert.equal((await show()).comments.length, 2);
  await send("/email/signout", {}, token);
  assert.equal((await guest({ email: undefined }, token)).status, 400);
});

test("someone whose address was misused can stop it", async () => {
  await guest();
  assert.equal((await send("/email/refuse", { link: linkIn(net.emails[0]) })).status, 200);
  assert.equal((await show()).pending, 0);
  assert.equal((await guest()).status, 403);
  assert.equal(net.emails.length, 1);
});

test("a proof from the browser confirms at once, and works once", async () => {
  delegate("mail.example");
  const good = await proof("Ann@mail.example");
  const { body } = await guest(good);
  assert.deepEqual([body.status, body.confirm, body.session.email], ["pending", undefined, "ann@mail.example"]);
  await call("/decisions", decide("trust", body.session.person));
  assert.equal((await guest(good)).body.status, "pending", "a second time");
  assert.equal((await guest(await proof("ann@mail.example"))).body.status, "shown");
  // Chrome and providers choose their own algorithms.
  for (const alg of ["ES256", "ES384"]) {
    assert.equal((await guest(await proof("ann@mail.example", { holder: newKeys(alg) }))).body.status, "shown", alg);
  }
});

test("a proof with anything wrong confirms nothing", async () => {
  delegate("mail.example");
  const old = Math.floor(Date.now() / 1000) - 3600;
  const bad = {
    "another address": ["eve@mail.example"],
    "another signer": ["ann@mail.example", { issuer: newKeys() }],
    "another issuer": ["ann@mail.example", { evt: { iss: "https://evil.example" } }],
    "pretending to be us": ["ann@mail.example", { evt: { iss: "https://comments.byk.im" } }],
    unverified: ["ann@mail.example", { evt: { email_verified: "true" } }],
    old: ["ann@mail.example", { evt: { iat: old } }],
    "old binding": ["ann@mail.example", { kb: { iat: old } }],
    "another site": ["ann@mail.example", { kb: { aud: "https://evil.example" } }],
    "another nonce": ["ann@mail.example", { kb: { nonce: "x" } }],
    "another token": ["ann@mail.example", { kb: { sd_hash: "x" } }],
    "another browser": ["ann@mail.example", { tokenFor: newKeys() }],
  };
  for (const [name, args] of Object.entries(bad)) {
    const good = await proof(...args);
    assert.equal((await send("/email/confirm", good)).status, args[0].startsWith("eve") ? 200 : 400, name);
  }
  assert.equal((await guest(await proof("eve@mail.example"))).body.session, undefined);
  net.lookups["_email-verification.mail.example"].push({ type: 16, data: "iss=evil.example" });
  assert.equal((await send("/email/confirm", await proof("ann@mail.example"))).status, 400);
});

/** Sign in to an email provider the way widget/email.ts does. */
async function provider(email, account, holder = newKeys("ES384")) {
  const start = await browse(`/email/start?${new URLSearchParams({ address: email, key: JSON.stringify(holder.jwk) })}`);
  if (start.status !== 303) return start.status;
  const target = new URL(start.headers.get("location"));
  net.flow = target.searchParams;
  net.account = { iss: "https://accounts.google.com", email, ...account };
  const end = await browse(`/email/callback?${new URLSearchParams({ state: net.flow.get("state"), code: "c" })}`);
  const answer = new URLSearchParams(new URL(end.headers.get("location")).hash.slice(1));
  if (answer.has("email-error")) return answer.get("email-error");
  const token = answer.get("email-proof");
  assert.equal(JSON.parse(Buffer.from(token.split(".")[0], "base64url")).alg, "ES384");
  const { nonce } = await (await browse("/email/nonce")).json();
  const sd_hash = createHash("sha256").update(`${token}~`).digest("base64url");
  const kb = holder.sign({ typ: "kb+jwt" }, { aud: "https://byk.im", iat: Math.floor(Date.now() / 1000), nonce, sd_hash });
  return (await send("/email/confirm", { proof: `${token}~${kb}`, nonce })).body.session?.email;
}

const signUp = (email, token) => send("/email/signup", { email, source: "/posts/a" }, token);

test("a confirmed address can sign up for emails without confirming again", async () => {
  delegate("mail.example");
  const { session } = (await send("/email/confirm", await proof("ann@mail.example"))).body;
  assert.deepEqual((await signUp("ann@mail.example", session.token)).body, { subscribed: true, emailed: false });
  assert.deepEqual(net.contacts, { "ann@mail.example": { optInStatus: null, email: "ann@mail.example", subscribed: true, source: "/posts/a" } });
  net.contacts["ann@mail.example"].optInStatus = "pending";
  assert.deepEqual((await signUp("ann@mail.example", session.token)).body, { subscribed: false, emailed: false });
  // Being Ann doesn't help with somebody else's address.
  assert.deepEqual((await signUp("eve@mail.example", session.token)).body, { subscribed: false, emailed: true });
  assert.equal(net.contacts["eve@mail.example"], undefined);
});

test("one link confirms a sign-up and comments", async () => {
  assert.deepEqual((await signUp("ann@mail.example")).body, { subscribed: false, emailed: true });
  assert.equal(net.emails[0].transactionalId, "signup-template");
  assert.deepEqual(Object.keys(net.emails[0].dataVariables), ["link"]);
  const link = linkIn(net.emails[0]);
  assert.deepEqual((await send("/email/about", { link })).body, { comments: false, signUp: true });
  // The same link does for a comment, so there is no second email.
  const mine = (await guest()).body;
  assert.equal(mine.emailed, true);
  await signUp("ann@mail.example");
  assert.equal(net.emails.length, 1);
  assert.deepEqual((await send("/email/about", { link })).body, { comments: true, signUp: true });
  assert.deepEqual(net.contacts, {});
  const { body } = await send("/email/confirm", { link, signUp: true, receipts: [mine.receipt] });
  assert.deepEqual([body.subscribed, body.others, body.session.email], [true, [], "ann@mail.example"]);
  assert.equal(net.contacts["ann@mail.example"].source, "/posts/a");
  assert.equal((await send("/email/about", { link })).status, 400);
});

test("nobody is signed up unless they say so", async () => {
  // Somebody else can type the address, so the link has to ask.
  await guest();
  await signUp("ann@mail.example");
  const [first, second] = net.emails.map(linkIn);
  assert.deepEqual((await send("/email/about", { link: first })).body, { comments: true, signUp: true });
  assert.equal((await send("/email/confirm", { link: first, signUp: false })).body.subscribed, undefined);
  assert.equal((await send("/email/confirm", { link: second, signUp: true })).body.subscribed, undefined);
  assert.deepEqual(net.contacts, {});

  await signUp("bob@mail.example");
  assert.equal((await send("/email/refuse", { link: linkIn(net.emails[2]) })).status, 200);
  assert.equal((await signUp("bob@mail.example")).status, 403);
  assert.equal(net.emails.length, 3);
});

test("Loops's own form takes over when we can't send a link", async () => {
  net.loopsDown = true;
  assert.deepEqual((await signUp("ann@mail.example")).body, { subscribed: false, emailed: false });
  net.loopsDown = false;
  assert.deepEqual((await signUp("ann@mail.example")).body, { subscribed: false, emailed: true });
});

test("Google and Microsoft vouch only for addresses that are theirs to vouch for", async () => {
  const mx = (domain, host) => { net.lookups[domain] = [{ type: 15, data: `10 ${host}` }]; };
  mx("work.example", "aspmx.l.google.com.");
  mx("corp.example", "corp-example.mail.protection.outlook.com.");
  mx("evil.example", "mx.google.com.evil.example.");
  const personal = "9188040d-6c67-4c5b-b112-36a304b66dad";
  const ms = (tid, extra) => ({ iss: `https://login.microsoftonline.com/${tid}/v2.0`, tid, ...extra });
  const cases = [
    ["ann@gmail.com", { email_verified: true }, "ann@gmail.com"],
    ["ann@gmail.com", { email_verified: false }, "unsure"],
    ["ann@gmail.com", { email_verified: true, email: "eve@gmail.com" }, "different"],
    ["ann@gmail.com", { email_verified: true, nonce: "x" }, "failed"],
    ["ann@gmail.com", { email_verified: true, aud: "x" }, "failed"],
    ["ann@work.example", { email_verified: true, hd: "work.example" }, "ann@work.example"],
    ["ann@work.example", { email_verified: true }, "unsure"],
    ["ann@hotmail.co.uk", ms(personal), "ann@hotmail.co.uk"],
    ["ann@corp.example", ms(personal, { xms_edov: true }), "unsure"],
    ["ann@corp.example", ms("t1", { xms_edov: "1" }), "ann@corp.example"],
    ["ann@corp.example", ms("t1"), "unsure"],
    ["ann@outlook.com", ms("t1"), "unsure"],
    ["ann@corp.example", ms("t1", { iss: "https://evil.example", xms_edov: true }), "failed"],
    ["ann@evil.example", {}, 400],
    // What we vouch for ourselves has to use the algorithm that we chose.
    ["ann@gmail.com", { email_verified: true }, 400, newKeys("ES256")],
    ["ann@gmail.com", { email_verified: true }, 400, { jwk: { ...newKeys("ES384").jwk, y: "AAAA" } }],
  ];
  for (const [email, account, expected, holder] of cases) {
    assert.equal(await provider(email, account, holder), expected, JSON.stringify([email, account]));
  }
  assert.equal((await guest({ email: "ann@work.example" })).body.confirm, "google");
  assert.equal(net.emails.length, 0);
  const { receipt } = (await guest({ email: "ann@live.com" })).body;
  assert.equal((await send("/email/link", { receipt })).body.emailed, true);
  assert.equal(net.emails[0].email, "ann@live.com");
  assert.equal((await browse("/email/callback?state=made-up&code=c")).headers.get("location"), "https://byk.im/comments/#email-error=expired");
});

test("bad guest comments are refused, and strangers can't fill the queue or send much mail", async () => {
  for (const extra of [{ name: " \u202e " }, { name: "x".repeat(61) }, { email: "nope" }, { email: 'a"@b.example' }, { text: "" }, { thread: `${POST_DOC}2` }]) {
    assert.equal((await guest(extra)).status, 400, JSON.stringify(extra));
  }
  assert.equal((await guest({ website: "spam" })).body.status, "pending");
  assert.equal((await show()).pending, 0);
  for (let i = 0; i < 5; i++) await guest();
  assert.equal((await guest()).status, 429);
  const db = await mf.getD1Database("DB");
  await db.exec(`INSERT INTO people (id, email, confirmed, emailed_at, created_at) SELECT 'x' || value, value, 0, ${Date.now()}, 0 FROM json_each('[${Array.from({ length: 50 }, (_, i) => i)}]')`);
  const before = net.emails.length;
  assert.equal((await guest({ email: "bob@mail.example" })).body.emailed, false);
  assert.equal(net.emails.length, before);
});

test("guests and atproto accounts can answer each other, about a passage too", async () => {
  const first = comment(OWNER);
  await call("/comments", first);
  const { uri } = (await guest({ replyTo: first, target: quoted() })).body;
  await call("/decisions", decide("show", uri));
  await call("/comments", comment(OWNER, { target: { source: uri } }));
  const { comments } = await show();
  assert.deepEqual(comments.map((c) => c.parent).sort(), [null, first, uri].sort());
  assert.equal(comments.find((c) => c.uri === uri).quote.exact, "a passage");
  assert.equal((await browse(new URL(uri).pathname)).headers.get("location"), `${PAGE}#comments`);
  await cron();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((await show()).comments.length, 3, "the schedule leaves guests alone");
});

test("pictures from Gravatar are for confirmed addresses only", async () => {
  net.gravatars = [createHash("sha256").update("ann@mail.example").digest("hex")];
  delegate("mail.example");
  await guest();
  const { person } = (await guest(await proof("ann@mail.example"))).body.session;
  const { secret } = await unlock();
  const stranger = (await queue(secret)).pending.find((c) => c.did !== person).did;
  const get = async (id) => (await browse(`/avatar/${encodeURIComponent(id)}`)).status;
  assert.deepEqual([await get(person), await get(stranger)], [200, 404]);
});

const SERVICE = "did:web:comments.byk.im#comments";
/** The token that an account's server signs to say who somebody is. */
function vouch(author, claims = {}, { alg = "ES256K", key = keyOf(author, alg), typ = "JWT" } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64({ typ, alg })}.${b64({ iss: author, aud: SERVICE, lxm: "im.byk.linkAccount", iat: now, exp: now + 60, jti: "x", ...claims })}`;
  return { token: `${body}.${Buffer.from(CURVES[alg].curve.sign(Buffer.from(body), key)).toString("base64url")}` };
}
const confirmed = async (email) => (await send("/email/confirm", await proof(email))).body.session;
const linkFor = async (token) => {
  const res = await mf.dispatchFetch("https://comments.byk.im/link", { headers: { authorization: `Bearer ${token}` } });
  return { status: res.status, ...(await res.json()) };
};

test("an account and an address are linked once both are proved, and either finds the other", async () => {
  delegate("mail.example");
  const ann = await confirmed("ann@mail.example");
  assert.deepEqual((await send("/link/find", vouch(ALICE))).body, { session: null, subscribed: false });
  assert.equal((await send("/link", vouch(ALICE), ann.token)).status, 200);
  assert.deepEqual((await linkFor(ann.token)).link, { did: ALICE, handle: "alice.example" });
  await signUp("ann@mail.example", ann.token);
  const found = (await send("/link/find", vouch(ALICE))).body;
  assert.deepEqual([found.session.email, found.session.person, found.subscribed], ["ann@mail.example", ann.person, true]);
  assert.equal((await linkFor(found.session.token)).link.did, ALICE);

  // Nobody else can tell.
  await guest({}, ann.token);
  await call("/comments", comment(ALICE));
  await call("/decisions", decide("trust", ann.person));
  await call("/decisions", decide("trust", ALICE));
  const { comments } = await show();
  assert.equal(comments.length, 2);
  assert.doesNotMatch(JSON.stringify(comments.find((c) => c.did === ann.person)), /alice/);
  assert.doesNotMatch(JSON.stringify(comments), /mail\.example/);

  // The last choice counts, and unlinking leaves nothing.
  const bob = await confirmed("bob@mail.example");
  await send("/link", vouch(ALICE), bob.token);
  assert.equal((await linkFor(ann.token)).link, null);
  assert.equal((await send("/link/delete", {}, bob.token)).status, 200);
  assert.equal((await send("/link/find", vouch(ALICE))).body.session, null);
});

test("a link needs proof of both", async () => {
  delegate("mail.example");
  const ann = await confirmed("ann@mail.example");
  assert.equal((await send("/link", vouch(ALICE))).status, 401);
  assert.equal((await linkFor("wrong")).status, 401);
  assert.equal((await send("/link/delete", {})).status, 401);
  const good = vouch(ALICE);
  const [header, , signature] = good.token.split(".");
  const changed = b64({ ...JSON.parse(Buffer.from(vouch(MALLORY).token.split(".")[1], "base64url")), iss: ALICE, jti: "y" });
  const now = Math.floor(Date.now() / 1000);
  for (const bad of [
    {}, { token: "nonsense" }, { token: `${good.token.slice(0, -8)}AAAAAAAA` }, { token: [header, changed, signature].join(".") },
    vouch(ALICE, {}, { key: keyOf(MALLORY, "ES256K") }),
    vouch(ALICE, {}, { alg: "ES256" }),
    vouch(ALICE, { aud: "did:web:other.example#comments" }), vouch(ALICE, { aud: "did:web:comments.byk.im" }),
    vouch(ALICE, { lxm: "com.atproto.repo.createRecord" }), vouch(ALICE, { lxm: undefined }),
    vouch(ALICE, { exp: now - 1 }), vouch(ALICE, { exp: now + 3600 }), vouch(ALICE, { exp: undefined }),
    vouch(ALICE, {}, { typ: "at+jwt" }),
  ]) assert.equal((await send("/link", bad, ann.token)).status, 403);
  assert.equal((await linkFor(ann.token)).link, null);

  // The other kind of key that accounts can have.
  net.accounts[ALICE].alg = "ES256";
  assert.equal((await send("/link", vouch(ALICE, {}, { alg: "ES256" }), ann.token)).status, 200);
  const { id, service } = await (await browse("/.well-known/did.json")).json();
  assert.equal(id + service[0].id, SERVICE);
});

test("what never got approved is forgotten", async () => {
  await guest();
  const kept = (await guest({ text: "Good" })).body.uri;
  await call("/decisions", decide("show", kept));
  await guest({ email: "bob@mail.example" });
  delegate("mail.example");
  await send("/link", vouch(ALICE), (await confirmed("cat@mail.example")).token);
  const db = await mf.getD1Database("DB");
  await db.exec("UPDATE comments SET checked_at = 1");
  await db.exec("UPDATE people SET created_at = 1, emailed_at = 1");
  await db.exec("UPDATE tokens SET expires_at = 1");
  await cron();
  await until(async () => (await db.prepare("SELECT COUNT(*) AS n FROM people").first("n")) === 2);
  assert.deepEqual((await db.prepare("SELECT uri FROM comments").all()).results, [{ uri: kept }]);
});
