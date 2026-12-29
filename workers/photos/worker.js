/**
 * photos.byk.im: turns Google Photos shared albums into data and images for byk.im/photos.
 *
 * Albums are entries in the ALBUMS KV namespace: the key is the album's address on the site
 * (lowercase letters, digits and hyphens) and the value is its Google Photos share link.
 *
 *   GET /albums.json                  every album, newest first
 *   GET /albums/<slug>.json           one album and its photos
 *   GET /<slug>/<photo>/<width>.webp  an image, only for photos in a listed album
 *   GET /<slug>[/<photo>]             a link to share: previews get the right title and picture,
 *                                     and people are sent on to byk.im/photos
 *   GET /<slug>/<photo>/preview.jpg   the picture for those previews (some apps can't show WebP)
 *   GET /latest.jpg                   the newest album's cover, for the preview of byk.im/photos
 *   GET /status.json                  when each album was last read, and any problem
 *
 * What was read from Google is kept in the STATE namespace. An album is read again when
 * somebody visits and the last read is over an hour old; visitors get the saved copy meanwhile.
 *
 * To change this Worker, edit it here and run `npx wrangler deploy` in this folder.
 */

const WIDTHS = [480, 960, 1600, 2400];

const SITE = "https://byk.im/photos/";
const ORIGIN = "https://photos.byk.im";
const PREVIEW_WIDTH = 1200;
const HOUR = 60 * 60;
const WEEK = 7 * 24 * HOUR;
const REFRESH_AFTER_MS = HOUR * 1000;
/** Bigger drops than this are only believed once a later read agrees. */
const SMALL_DROP = 5;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const IMAGE_ROUTE = /^\/([a-z0-9-]+)\/([0-9a-f]{12})\/(?:(\d+)\.webp|preview\.jpg)$/;
const SHARE_ROUTE = /^\/([a-z0-9-]+)(?:\/([0-9a-f]{12}))?\/?$/;
const ALBUM_ROUTE = /^\/albums\/([a-z0-9-]+)\.json$/;

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (request.method !== "GET" && request.method !== "HEAD") return text("Method not allowed", 405);
    if (pathname === "/") return Response.redirect(SITE, 302);
    if (pathname === "/robots.txt") return text("User-agent: *\nAllow: /\n", 200, HOUR);
    if (pathname === "/albums.json") return listAlbums(env, ctx);
    if (pathname === "/status.json") return status(env);

    const album = pathname.match(ALBUM_ROUTE);
    if (album) return showAlbum(album[1], env, ctx);
    const image = pathname.match(IMAGE_ROUTE);
    if (image) return serveImage(image[1], image[2], image[3] && Number(image[3]), env);
    if (pathname === "/latest.jpg") return latestCover(env);
    const shared = pathname.match(SHARE_ROUTE);
    if (shared) return sharePage(shared[1], shared[2], env, ctx);
    return text("Not found", 404);
  },
};

// ---- Pages -----------------------------------------------------------------------------

async function listAlbums(env, ctx) {
  const { slugs } = await listedSlugs(env);
  const states = await Promise.all(slugs.map((slug) => env.STATE.get(slug, "json")));
  // Reading an album takes most of the free plan's 10 ms of CPU, so each request reads only the
  // one that has waited longest.
  const oldest = states.reduce(
    (best, state, i) => (checkedAt(state) < checkedAt(states[best]) ? i : best),
    0,
  );
  if (slugs.length) states[oldest] = await currentState(slugs[oldest], env, ctx, states[oldest]);
  ctx.waitUntil(forgetUnlisted(slugs, env, ctx));
  // While new albums are still waiting for their turn, let the next request through to read one.
  const waiting = states.some((state) => !state);
  const albums = slugs
    .map((slug, i) => ({ slug, state: states[i] }))
    .filter(({ state }) => state?.photos.length)
    .map(({ slug, state }) => {
      const times = state.photos.map((photo) => photo.taken).filter((time) => time !== null);
      return {
        slug,
        title: state.title ?? slug,
        count: state.photos.length,
        from: times.length ? times.reduce((a, b) => Math.min(a, b)) : null,
        to: times.length ? times.reduce((a, b) => Math.max(a, b)) : null,
        cover: publicPhoto(state.photos[0]),
      };
    })
    .sort((a, b) => (b.to ?? 0) - (a.to ?? 0));
  return json({ widths: WIDTHS, albums }, 200, waiting ? 0 : 300);
}

async function showAlbum(slug, env, ctx) {
  if (!(await shareLink(slug, env))) return json({ error: "No such album" }, 404);
  const state = await currentState(slug, env, ctx);
  if (!state?.photos.length) return json({ error: "This album can't be read right now" }, 503);
  return json({
    slug,
    title: state.title ?? slug,
    widths: WIDTHS,
    photos: state.photos.map(publicPhoto),
  });
}

async function status(env) {
  const { slugs, badNames } = await listedSlugs(env);
  const albums = await Promise.all(
    slugs.map(async (slug) => {
      const state = await env.STATE.get(slug, "json");
      if (!state) return { slug, problem: "Not read yet" };
      const { photos, videos, partial, readAt, checkedAt, problem } = state;
      return { slug, photos: photos.length, videosSkipped: videos, partial, readAt, checkedAt, problem };
    }),
  );
  const problem = "Use only lowercase letters, digits and hyphens in the name";
  return json([...albums, ...badNames.map((name) => ({ slug: name, problem }))], 200, 0);
}

/** Preview bots don't run scripts, so byk.im's static page can't describe a single album. This can. */
async function sharePage(slug, id, env, ctx) {
  const state = (await shareLink(slug, env)) && (await currentState(slug, env, ctx));
  if (!state?.photos.length) return Response.redirect(SITE, 302);
  const index = id ? state.photos.findIndex((photo) => photo.id === id) : 0;
  const photo = state.photos[Math.max(index, 0)];
  const single = id && index >= 0;
  const target = `${SITE}?album=${slug}${single ? `#${id}` : ""}`;
  const url = `${ORIGIN}/${slug}${single ? `/${id}` : ""}`;
  const title = escapeHtml(state.title ?? slug);
  const description = single
    ? `Photo ${index + 1} of ${state.photos.length}`
    : `${state.photos.length} photos`;
  const width = Math.min(PREVIEW_WIDTH, photo.width);
  const body = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>${title}</title>
<link rel="canonical" href="${url}">
<meta name="description" content="${description}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Read at BYK's">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${description}">
<meta property="og:url" content="${url}">
<meta property="og:image" content="${ORIGIN}/${slug}/${photo.id}/preview.jpg">
<meta property="og:image:width" content="${width}">
<meta property="og:image:height" content="${Math.round((width * photo.height) / photo.width)}">
<meta name="twitter:card" content="summary_large_image">
<meta http-equiv="refresh" content="0;url=${target}">
<script>location.replace(${JSON.stringify(target)})</script>
<p><a href="${target}">${title}</a></p>
</html>
`;
  return new Response(body, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": cacheFor(300) },
  });
}

const escapeHtml = (value) => value.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);

const publicPhoto = ({ id, width, height, taken }) => ({ id, width, height, taken });

// ---- Images ----------------------------------------------------------------------------

async function latestCover(env) {
  const { slugs } = await listedSlugs(env);
  const states = await Promise.all(slugs.map((slug) => env.STATE.get(slug, "json")));
  const newest = slugs
    .map((slug, i) => ({ slug, photos: states[i]?.photos ?? [] }))
    .filter(({ photos }) => photos.length)
    .sort((a, b) => (b.photos[0].taken ?? 0) - (a.photos[0].taken ?? 0))[0];
  return newest
    ? serveImage(newest.slug, newest.photos[0].id, undefined, env, 24 * HOUR)
    : text("Not found", 404);
}

/** Without a width, this is the JPEG for link previews. */
async function serveImage(slug, id, width, env, maxAge = WEEK) {
  if ((width !== undefined && !WIDTHS.includes(width)) || !(await shareLink(slug, env)))
    return text("Not found", 404);
  const state = await env.STATE.get(slug, { type: "json", cacheTtl: 60 });
  const photo = state?.photos.find((candidate) => candidate.id === id);
  if (!photo || !isImageUrl(photo.url)) return text("Not found", 404);
  try {
    // "rw" asks for WebP and "rj" for JPEG. Google never enlarges past the original.
    const size = width ? `w${width}-rw` : `w${PREVIEW_WIDTH}-rj`;
    const image = await fetch(`${photo.url}=${size}`, { signal: AbortSignal.timeout(20_000) });
    const type = image.headers.get("content-type") ?? "";
    if (image.ok && type.startsWith("image/")) {
      return new Response(image.body, {
        headers: {
          "content-type": type,
          "cache-control": `public, max-age=${maxAge}, stale-if-error=${WEEK}`,
          "cache-tag": `album-${slug},photo-${id}`,
          "x-content-type-options": "nosniff",
        },
      });
    }
    await image.body?.cancel();
  } catch (error) {
    console.error("Image failed", slug, id, String(error));
  }
  return text("Image unavailable", 502);
}

// ---- Albums ----------------------------------------------------------------------------

async function listedSlugs(env) {
  const { keys } = await env.ALBUMS.list();
  const names = keys.map((key) => key.name);
  return {
    slugs: names.filter((name) => SLUG.test(name)),
    badNames: names.filter((name) => !SLUG.test(name)),
  };
}

const shareLink = async (slug, env) => (SLUG.test(slug) ? env.ALBUMS.get(slug, { cacheTtl: 60 }) : null);

const checkedAt = (state) => state?.checkedAt ?? 0;

/** The saved copy, refreshed in the background when it's old. Waits only for a new album. */
async function currentState(slug, env, ctx, known) {
  const saved = known ?? (await env.STATE.get(slug, "json"));
  if (saved && Date.now() - saved.checkedAt < REFRESH_AFTER_MS) return saved;
  const refreshing = refresh(slug, saved, env, ctx);
  if (!saved?.photos.length) return refreshing;
  ctx.waitUntil(refreshing);
  return saved;
}

async function refresh(slug, saved, env, ctx) {
  const now = Date.now();
  const before = saved?.photos ?? [];
  let next;
  let removed = [];
  try {
    const link = ((await env.ALBUMS.get(slug)) ?? "").trim();
    const album = await readSharedAlbum(link);
    const kept = new Set(album.photos.map((photo) => photo.id));
    removed = before.filter((photo) => !kept.has(photo.id));
    // A bad read mustn't empty the gallery, so a big drop has to show up twice, an hour apart.
    if (removed.length > Math.max(SMALL_DROP, before.length / 2) && !saved.dropSeen) {
      next = {
        ...saved,
        checkedAt: now,
        dropSeen: true,
        problem: `${removed.length} of ${before.length} photos are missing; waiting for the next read to confirm`,
      };
      removed = [];
    } else {
      next = { ...album, readAt: now, checkedAt: now, dropSeen: false, problem: null };
    }
  } catch (error) {
    removed = [];
    const empty = { title: null, photos: [], videos: 0, partial: false, readAt: null };
    next = { ...(saved ?? empty), checkedAt: now, dropSeen: false, problem: error.message };
    console.error("Album failed", slug, error.message);
  }
  await env.STATE.put(slug, JSON.stringify(next));
  if (removed.length)
    await purge(
      removed.map((photo) => `photo-${photo.id}`),
      ctx,
    );
  return next;
}

/** Drops what we saved for albums that were taken out of the ALBUMS namespace. */
async function forgetUnlisted(slugs, env, ctx) {
  const { keys } = await env.STATE.list();
  for (const { name } of keys) {
    if (slugs.includes(name)) continue;
    await env.STATE.delete(name);
    await purge([`album-${name}`], ctx);
  }
}

async function purge(tags, ctx) {
  for (let i = 0; i < tags.length; i += 100) {
    try {
      const result = await ctx.cache?.purge({ tags: tags.slice(i, i + 100) });
      if (result && !result.success) console.error("Purge failed", JSON.stringify(result.errors));
    } catch (error) {
      console.error("Purge failed", String(error));
    }
  }
}

// ---- Google Photos ---------------------------------------------------------------------

/**
 * Reads a public shared album page. This is unofficial: Google embeds the data in
 * `AF_initDataCallback({... data: [...] ...})` calls and may change it. The photo list is
 * found by its shape, and anything unexpected throws, so a change never looks like an empty album.
 */
async function readSharedAlbum(link) {
  if (!isShareLink(link)) throw new Error("The value isn't a Google Photos share link");
  const response = await fetch(link, {
    headers: {
      "user-agent": "Mozilla/5.0 (compatible; byk-photos/1.0; +https://byk.im/photos/)",
      "accept-language": "en",
    },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`Google answered ${response.status}`);
  if (response.url && !isShareLink(response.url)) {
    throw new Error("The link no longer opens a shared album. Is link sharing still on?");
  }
  return parseSharedAlbum(await response.text());
}

export async function parseSharedAlbum(html) {
  let best = null;
  for (const data of embeddedData(html)) {
    const items = data[1];
    if (Array.isArray(items) && items.some(isItem) && !(best?.[1].length >= items.length)) best = data;
  }
  if (!best) throw new Error("No photos found. The album may be empty, or Google changed its page");

  const items = best[1].filter(isItem);
  const photos = items.filter((item) => !isVideo(item));
  return {
    title: albumTitle(best, html),
    photos: await Promise.all(
      photos.map(async (item) => {
        const [url, width, height] = item[1];
        return { id: await shortId(item[0]), url, width, height, taken: takenAt(item) };
      }),
    ),
    videos: items.length - photos.length,
    // Google puts only the first part of a very large album in the page.
    partial: typeof best[2] === "string" && best[2].length > 0,
  };
}

function* embeddedData(html) {
  const marker = "AF_initDataCallback(";
  for (let at = html.indexOf(marker); at !== -1; at = html.indexOf(marker, at + 1)) {
    const end = html.indexOf("</script>", at);
    const script = html.slice(at, end === -1 ? undefined : end);
    const start = script.indexOf("[", script.indexOf("data:"));
    if (start === -1 || !script.includes("googleusercontent.com")) continue;
    const side = script.lastIndexOf(", sideChannel:");
    try {
      const data = JSON.parse(script.slice(start, side > start ? side : script.lastIndexOf("]") + 1));
      if (Array.isArray(data)) yield data;
    } catch {
      // Not the block we want. The caller throws if none of them is.
    }
  }
}

function isShareLink(link) {
  if (!URL.canParse(link)) return false;
  const { protocol, hostname, pathname } = new URL(link);
  if (protocol !== "https:") return false;
  if (hostname === "photos.app.goo.gl") return pathname.length > 1;
  return hostname === "photos.google.com" && pathname.startsWith("/share/");
}

const isImageUrl = (url) =>
  typeof url === "string" && /^https:\/\/lh\d\.googleusercontent\.com\/[\w\-/]+$/.test(url);

const isItem = (item) =>
  Array.isArray(item) &&
  typeof item[0] === "string" &&
  Array.isArray(item[1]) &&
  isImageUrl(item[1][0]) &&
  item[1][1] > 0 &&
  item[1][2] > 0;

const isVideo = (item) => {
  const extra = item.at(-1);
  return typeof extra === "object" && extra !== null && "76647426" in extra;
};

/** When the photo was taken, in its own local time, as epoch milliseconds. */
function takenAt(item) {
  if (typeof item[2] !== "number") return null;
  const offset = Math.abs(item[4]) <= 14 * HOUR * 1000 ? item[4] : 0;
  return item[2] + offset;
}

function albumTitle(data, html) {
  const name = Array.isArray(data[3]) ? data[3][1] : null;
  if (typeof name === "string" && name.trim()) return name.trim();
  const title = html
    .match(/<title[^>]*>([^<]*)<\/title>/)?.[1]
    .replace(/ - Google Photos\s*$/, "")
    .trim();
  return title
    ? title
        .replace(/&#39;/g, "'")
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, "&")
    : null;
}

async function shortId(uid) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(uid)));
  return Array.from(digest.slice(0, 6), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// ---- Responses -------------------------------------------------------------------------

const cacheFor = (seconds) => (seconds ? `public, max-age=${seconds}` : "no-store");

const text = (body, code, seconds = 0) =>
  new Response(body, { status: code, headers: { "cache-control": cacheFor(seconds) } });

const json = (body, code = 200, seconds = code === 200 ? 300 : 0) =>
  Response.json(body, {
    status: code,
    headers: { "cache-control": cacheFor(seconds), "access-control-allow-origin": "*" },
  });
