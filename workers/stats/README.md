# byk-stats

The small Cloudflare Worker that helps [the blog](https://byk.im) count its readers in
[Sentry](https://sentry.io). The browser side is `src/scripts/analytics.ts` and `sentry.ts`.

- **What it does:** it is the server half of Sentry's
  [automatic tunnel](https://docs.sentry.io/platforms/javascript/guides/cloudflare/configuration/tunneling/),
  which the static site doesn't have. The browser sends what it measured to a path on `byk.im`,
  because ad blockers stop requests to Sentry itself, and `serveTunnelIntegration` passes it on. At
  the same path, it tells the browser its country and whether it has been here today.
- **What it doesn't do:** set cookies, store anything, or pass on the visitor's IP address.

## Deploys

Cloudflare deploys it when this folder or `src/config.mjs` changes on `master`. `sentryDsn` in
`src/config.mjs` is the DSN for both the browser and this Worker.

The path (`/dvtyhh`) is a hash of the DSN, so **changing the DSN also changes the route** in
`wrangler.jsonc`. `pnpm test` fails until they match, and says what it should be.

## What ends up in Sentry

| Metric       | Attributes                                                    |
| ------------ | ------------------------------------------------------------- |
| `page_view`  | `first_today`: the first page this browser opened today (UTC) |
| `photo_view` | `photo`: the photo's id                                       |

Both also have these, and so do the page speed spans:

- `page`: the path. Albums are `/photos/<album>/`.
- `visit`: somebody came from elsewhere, not from another page of the blog. Then there is also
  `referrer` (`direct` if unknown), and `utm_source`, `utm_medium` and `utm_campaign` if the link had them.
- `country`: two letters.

So visitors in a day are `page_view` where `first_today` is true, and visits are `page_view` where
`visit` is true. Somebody who comes back tomorrow, or uses another browser, counts again.

Sentry keeps metrics for 30 days, and a sample of spans for 13 months. For anything older than a
month, count `pageload` and `navigation` spans by `page` instead. Those include every photo opened.
