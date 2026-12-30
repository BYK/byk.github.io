# photos.byk.im

The Cloudflare Worker behind [byk.im/photos](https://byk.im/photos/). It reads Google Photos
shared albums and serves their photos. It can't fetch anything else.

## Add an album

1. In Google Photos, share the album with a link and turn collaboration off. Otherwise anyone
   with the link may be able to add photos, and they would be published.
2. In the Cloudflare dashboard, open the KV namespace **photo-albums** and add an entry:
   - **Key:** the album's address, such as `stanborough-park` (lowercase letters, digits, hyphens)
   - **Value:** the share link, such as `https://photos.app.goo.gl/...`

It appears within about five minutes, with no build or deploy. Comments open once the album has a
[standard.site](https://standard.site) record, which the site's daily deploy adds. To have it
sooner, run the "Deploy to GitHub Pages" workflow by hand.

Delete the entry to take the album down. If it doesn't show up, <https://photos.byk.im/status.json> says why.

## Good to know

- An album is read again when somebody visits, at most once an hour. If Google fails, the last
  good copy stays up. If most of an album vanishes, that is only believed after a second read.
- The album list and long albums load more as you scroll.
- Images are cached for a week. Removing a photo also clears it from Cloudflare's cache.
- The viewer shows the camera, lens and settings when the original JPEG has them. The Worker never
  reads or shows a photo's location.
- Links from the Share buttons (`photos.byk.im/<album>`) carry a proper title and picture for
  previews, then forward to the blog.
- The albums are a standard.site publication of their own, with one document for each album and
  none for single photos. `scripts/publish-standard-site.mjs` writes the records, and the share
  pages here link to them.
- Reading share pages is unofficial, so Google can break it. `parseSharedAlbum` in `worker.js`
  is the only part that knows the format.
- Videos are skipped, and Google lists only the first part of a very large album. `status.json`
  shows both. Split an album that is marked `partial` into several.

## Change the Worker

```sh
node --test workers/photos/worker.test.mjs
cd workers/photos && npx wrangler deploy
```
