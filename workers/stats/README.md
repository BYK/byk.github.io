# byk.im/hello

The small Cloudflare Worker that helps [the blog](https://byk.im) count its readers in
[Sentry](https://sentry.io). The browser side is `src/scripts/analytics.ts` and `sentry.ts`.

- **What it does:** passes what the browser measured on to our Sentry project, because ad blockers
  stop requests to Sentry itself. It also tells the browser its country and whether it has been
  here today.
- **What it doesn't do:** set cookies, store anything, or pass on the visitor's IP address.

## Turn it on

1. Deploy this Worker: `pnpm install && pnpm run deploy` in this folder.
2. Set `sentryDsn` in `src/config.mjs`. The Worker reads it too, so deploy it again after a change.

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
