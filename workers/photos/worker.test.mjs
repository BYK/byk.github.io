// Run with: node --test workers/photos/worker.test.mjs
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { PHOTOS_PUBLICATION_URI, photosUri } from "../../src/lib/atproto-records.mjs";
import worker, { parseSharedAlbum } from "./worker.js";

const LINK = "https://photos.app.goo.gl/abc";
const HOUR = 60 * 60 * 1000;
const imageUrl = (uid) => `https://lh3.googleusercontent.com/pw/AP1Gcz${uid}`;
const many = (count) => Array.from({ length: count }, (_, i) => ({ uid: `photo${i}` }));

/** A page laid out like a Google Photos shared album. */
function sharePage(photos, { title = "Istanbul", next = "" } = {}) {
  const items = photos.map(({ uid, url = imageUrl(uid), taken = 1535348376000, video }) => [
    uid,
    [url, 4000, 3000, null],
    taken,
    "dedupe",
    3_600_000,
    1565370026893,
    video ? { 76647426: [1200] } : { 1: "with ], and }); inside" },
  ]);
  const data = JSON.stringify([null, items, next, ["AF1Qip", title]]);
  return `<title>x - Google Photos</title>
<script>AF_initDataCallback({key: 'ds:0', hash: '1', data:["me",["https://lh3.googleusercontent.com/a/me"]], sideChannel: {}});</script>
<script>AF_initDataCallback({key: 'ds:1', hash: '2', data:${data}, sideChannel: {}});</script>`;
}

function kv(entries = {}) {
  const map = new Map(Object.entries(entries));
  const metadata = new Map();
  let reads = 0;
  return {
    map,
    reads: () => reads,
    get: async (key, type) => {
      reads++;
      const value = map.get(key) ?? null;
      return value && (type === "json" || type?.type === "json") ? JSON.parse(value) : value;
    },
    put: async (key, value, options) => {
      assert.ok(JSON.stringify(options?.metadata ?? {}).length <= 1024);
      map.set(key, value);
      metadata.set(key, options?.metadata);
    },
    delete: async (key) => void map.delete(key),
    // Two at a time, to exercise paging.
    list: async ({ cursor = 0 } = {}) => {
      const names = [...map.keys()].sort();
      const keys = names.slice(cursor, cursor + 2).map((name) => ({ name, metadata: metadata.get(name) }));
      const list_complete = cursor + 2 >= names.length;
      return { keys, list_complete, ...(list_complete ? {} : { cursor: cursor + 2 }) };
    },
  };
}

let env, page, now, purged, requested;

beforeEach(() => {
  env = { ALBUMS: kv({ istanbul: LINK }), STATE: kv() };
  page = sharePage(many(20));
  now = 1e12;
  purged = [];
  requested = [];
  Date.now = () => now;
  globalThis.fetch = async (url) => {
    requested.push(url);
    if (page === null) return new Response("no", { status: 500 });
    if (url === LINK) return new Response(page);
    return new Response(url, { headers: { "content-type": "image/webp", "set-cookie": "tracker=1" } });
  };
});

async function get(path, init) {
  const waiting = [];
  const cache = { purge: async ({ tags }) => (purged.push(...tags), { success: true }) };
  const response = await worker.fetch(new Request(`https://photos.byk.im${path}`, init), env, {
    waitUntil: (promise) => waiting.push(promise),
    cache,
  });
  await Promise.all(waiting);
  return response;
}
const getJson = async (path) => (await get(path)).json();

test("reads photos, sizes, local dates and the title, and skips videos", async () => {
  const album = await parseSharedAlbum(
    sharePage([{ uid: "a" }, { uid: "v", video: true }], { next: "more" }),
  );
  assert.equal(album.title, "Istanbul");
  assert.deepEqual([album.photos.length, album.videos, album.partial], [1, 1, true]);
  assert.deepEqual(
    { ...album.photos[0], id: "" },
    { id: "", url: imageUrl("a"), width: 4000, height: 3000, taken: 1535351976000 },
  );
});

test("throws rather than returning an empty album, and ignores addresses that aren't Google's", async () => {
  await assert.rejects(parseSharedAlbum("<html>New design!</html>"), /No photos found/);
  const mixed = sharePage([{ uid: "a" }, { uid: "b", url: "https://lh3.googleusercontent.com.evil.test/x" }]);
  assert.equal((await parseSharedAlbum(mixed)).photos.length, 1);
});

test("an album added to KV shows up without a deploy, newest first", async () => {
  assert.deepEqual(
    (await getJson("/albums.json")).albums.map((album) => album.slug),
    ["istanbul"],
  );
  page = sharePage([{ uid: "new", taken: 1.7e12 }], { title: "Wales" });
  env.ALBUMS.map.set("wales", LINK);
  const { albums } = await getJson("/albums.json");
  assert.deepEqual(
    albums.map(({ slug, title, count }) => [slug, title, count]),
    [
      ["wales", "Wales", 1],
      ["istanbul", "Istanbul", 20],
    ],
  );
  assert.equal(JSON.stringify(albums).includes("googleusercontent"), false);
});

test("reads Google at most once an hour per album, and serves the saved copy meanwhile", async () => {
  await get("/albums/istanbul.json");
  await get("/albums/istanbul.json");
  assert.equal(requested.length, 1);
  now += HOUR + 1;
  page = sharePage(many(21));
  assert.equal((await getJson("/albums/istanbul.json")).photos.length, 20);
  assert.equal((await getJson("/albums/istanbul.json")).photos.length, 21);
  assert.equal(requested.length, 2);
});

test("keeps the last good copy when Google fails or changes its page", async () => {
  await get("/albums.json");
  for (const broken of [null, "<html>New design!</html>"]) {
    now += HOUR + 1;
    page = broken;
    await get("/albums.json");
    assert.equal((await getJson("/albums/istanbul.json")).photos.length, 20);
    assert.ok((await getJson("/status.json"))[0].problem);
  }
});

test("believes a big drop only when a second read agrees", async () => {
  await get("/albums.json");
  page = sharePage(many(4));
  now += HOUR + 1;
  await get("/albums.json");
  assert.equal((await getJson("/albums/istanbul.json")).photos.length, 20);
  now += HOUR + 1;
  await get("/albums.json");
  assert.equal((await getJson("/albums/istanbul.json")).photos.length, 4);
  assert.equal(purged.length, 16);
});

test("serves only listed photos at fixed sizes, without Google's cookies", async () => {
  const [{ id }] = (await getJson("/albums/istanbul.json")).photos;
  const image = await get(`/istanbul/${id}/960.webp`);
  assert.equal(await image.text(), `${imageUrl("photo0")}=w960-rw`);
  assert.match(image.headers.get("cache-control"), /max-age=604800/);
  assert.equal(image.headers.get("set-cookie"), null);
  const before = requested.length;
  for (const path of [
    `/istanbul/${id}/961.webp`,
    `/istanbul/${"0".repeat(12)}/960.webp`,
    `/other/${id}/960.webp`,
    "/https://evil.test/a.webp",
    "/albums/other.json",
  ]) {
    assert.equal((await get(path)).status, 404, path);
  }
  assert.equal(requested.length, before);
  assert.equal((await get("/albums.json", { method: "POST" })).status, 405);
  page = null;
  const failed = await get(`/istanbul/${id}/960.webp`);
  assert.deepEqual([failed.status, failed.headers.get("cache-control")], [502, "no-store"]);
});

test("removing an album from KV takes down its page, images and saved copy", async () => {
  const [{ id }] = (await getJson("/albums/istanbul.json")).photos;
  env.ALBUMS.map.delete("istanbul");
  assert.equal((await get(`/istanbul/${id}/960.webp`)).status, 404);
  assert.deepEqual((await getJson("/albums.json")).albums, []);
  assert.equal(env.STATE.map.size, 0);
  assert.deepEqual(purged, ["album-istanbul"]);
});

test("explains bad entries instead of breaking the rest", async () => {
  env.ALBUMS.map.set("Bad Name", LINK).set("wrong-link", "https://example.com/album");
  await get("/albums.json");
  assert.equal((await getJson("/albums.json")).albums.length, 1);
  const problems = Object.fromEntries(
    (await getJson("/status.json")).map(({ slug, problem }) => [slug, problem]),
  );
  assert.equal(problems.istanbul, null);
  assert.match(problems["Bad Name"], /lowercase/);
  assert.match(problems["wrong-link"], /share link/);
  assert.equal((await get("/")).headers.get("location"), "https://byk.im/photos/");
});

test("share links describe the album or photo to preview bots and send people to the blog", async () => {
  page = sharePage(many(3), { title: `Cats & "tea" <script>` });
  const [, { id }] = (await getJson("/albums/istanbul.json")).photos;
  const album = await (await get("/istanbul")).text();
  assert.match(album, /og:title" content="Cats &#38; &#34;tea&#34; &#60;script&#62;"/);
  assert.match(album, /url=https:\/\/byk\.im\/photos\/\?album=istanbul"/);
  const photo = await (await get(`/istanbul/${id}`)).text();
  assert.match(photo, /Photo 2 of 3/);
  assert.ok(album.includes(`<link rel="site.standard.document" href="${photosUri("istanbul")}">`));
  assert.match(album, /site-comments:record" content="always"/);
  assert.ok(photo.includes(`<link rel="site.standard.document" href="${photosUri("istanbul", id)}">`));
  assert.match(photo, /site-comments:record" content="commented"/);
  assert.equal(await (await get("/.well-known/site.standard.publication")).text(), PHOTOS_PUBLICATION_URI);
  assert.ok(photo.includes(`og:image" content="https://photos.byk.im/istanbul/${id}/preview.jpg"`));
  assert.ok(photo.includes(`?album=istanbul#${id}`));
  assert.equal(await (await get(`/istanbul/${id}/preview.jpg`)).text(), `${imageUrl("photo1")}=w1200-rj`);
  assert.equal(await (await get("/latest.jpg")).text(), `${imageUrl("photo0")}=w1200-rj`);
  assert.equal((await get("/nothing-here")).headers.get("location"), "https://byk.im/photos/");
});

test("reads one album per request, and isn't cached until every new album has been read", async () => {
  for (const slug of ["a", "b"]) env.ALBUMS.map.set(slug, LINK);
  const seen = [];
  for (let i = 0; i < 4; i++) {
    const response = await get("/albums.json");
    seen.push([
      (await response.json()).albums.length,
      response.headers.get("cache-control"),
      requested.length,
    ]);
  }
  assert.deepEqual(seen, [
    [1, "no-store", 1],
    [2, "no-store", 2],
    [3, "public, max-age=300", 3],
    [3, "public, max-age=300", 3],
  ]);
});

test("lists many albums without opening any of them", async () => {
  for (let i = 0; i < 9; i++) env.ALBUMS.map.set(`album-${i}`, LINK);
  for (let i = 0; i < 10; i++) await get("/albums.json");
  const before = env.STATE.reads();
  assert.equal((await getJson("/albums.json")).albums.length, 10);
  assert.equal(env.STATE.reads(), before);
});

test("tries a failed new album again after five minutes, so a corrected link shows up soon", async () => {
  env.ALBUMS.map.set("istanbul", "https://example.com/oops");
  assert.equal((await getJson("/albums.json")).albums.length, 0);
  env.ALBUMS.map.set("istanbul", LINK);
  assert.equal((await getJson("/albums.json")).albums.length, 0);
  now += 5 * 60 * 1000;
  assert.equal((await getJson("/albums.json")).albums.length, 1);
});

test("saves a new album before looking it up, so its first images work", async () => {
  await get("/albums.json");
  assert.equal(env.STATE.reads(), 0);
  const [{ id }] = (await getJson("/albums/istanbul.json")).photos;
  assert.equal((await get(`/istanbul/${id}/480.webp`)).status, 200);
});

test("shows camera details from the start of the original, and never the location", async () => {
  // A tiny Sony photo that also has a GPS position in it.
  const file = Buffer.from(SONY_JPEG, "base64");
  const [{ id }] = (await getJson("/albums/istanbul.json")).photos;
  const path = `/istanbul/${id}/info.json`;
  const google = globalThis.fetch;
  let served = file;
  let asked;
  globalThis.fetch = async (url, init) => {
    asked = [url, init.headers.range];
    return new Response(served, { headers: { "content-type": "image/jpeg" } });
  };

  const response = await get(path);
  assert.deepEqual(await response.json(), {
    camera: "Sony ILCE-6700",
    lens: "E 70-350mm F4.5-6.3 G OSS",
    focalLength: "350mm",
    aperture: "f/5.6",
    exposure: "1/250s",
    iso: 400,
  });
  assert.deepEqual(asked, [`${imageUrl("photo0")}=d`, "bytes=0-65535"]);
  assert.match(response.headers.get("cache-control"), /max-age=604800/);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");

  // Nothing to show, not a JPEG, or cut off anywhere: no details, and no error.
  served = Buffer.from("not a photo");
  assert.deepEqual(await getJson(path), {});
  for (let length = 0; length < file.length; length += 7) {
    served = file.subarray(0, length);
    assert.equal((await get(path)).status, 200, `cut at ${length}`);
  }

  globalThis.fetch = google;
  page = null;
  const failed = await get(path);
  assert.deepEqual([failed.status, failed.headers.get("cache-control")], [502, "no-store"]);
  assert.equal((await get(`/istanbul/${"0".repeat(12)}/info.json`)).status, 404);
  assert.equal((await get(`/other/${id}/info.json`)).status, 404);
});

const SONY_JPEG =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/4QEMRXhpZgAASUkqAAgAAAAEAA8BAgAFAAAAPgAAABABAgAKAAAARAAAAGmHBAABAAAATgAAACWIBAABAAAAzgAAAAAAAABTT05ZAABJTENFLTY3MDAABgCaggUAAQAAAJwAAACdggUAAQAAAKQAAAAniAMAAQAAAJABAAAKkgUAAQAAAKwAAAAFpAMAAQAAAA0CAAA0pAIAGgAAALQAAAAAAAAAAQAAAPoAAAAcAAAABQAAAF4BAAABAAAARSA3MC0zNTBtbSBGNC41LTYuMyBHIE9TUwACAAEAAgACAAAATgAAAAIABQADAAAA7AAAAAAAAAAyAAAAAQAAACkAAAABAAAAAAAAAAEAAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAoADwDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDjaKKK+9PkwooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKAP/9k=";
