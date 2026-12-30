# comments.byk.im

The Cloudflare Worker behind the comments on blog posts, photo albums and photos. Each comment is
a record in the commenter's own atproto (Bluesky) account. The Worker keeps a cache of the ones
that point at this site, decides which to show, and serves the widget (`widget/`) to every page.

## Moderate

Sign in as `byk.im` at <https://byk.im/comments/>. Someone's first comment waits there. Approving
the person lets them post freely from then on, on the blog and the gallery alike.

Approvals, hides and blocks are records in the owner's account. That is why there is no admin
password, and why the database can be rebuilt from scratch. They are public, like everything on
atproto. So are hidden comments: this controls what the site shows, not what exists.

## Deploy

Cloudflare Workers Builds deploys this Worker when a push to `master` changes `workers/comments`.
It runs the checks and tests first, and a failure leaves the live version alone. Database
migrations are not part of that: run `pnpm db:migrate` before pushing code that needs one.

To deploy by hand, or on another Cloudflare account:

```sh
cd workers/comments
pnpm install
npx wrangler login
pnpm db:create     # only for a new database: put its id in wrangler.jsonc
pnpm db:migrate
pnpm run deploy
```

Deploy it before the blog. Until it is there, posts and photos simply show no comments.

To hear about comments awaiting approval, run `npx wrangler secret put NOTIFY_URL` and give it an
https address that accepts a plain-text POST, such as an ntfy topic.

## Good to know

- Photos and albums are known by their share links, `photos.byk.im/<album>/<photo>`. Renaming an
  album's KV entry therefore leaves its comments behind. So may removing a photo from the album
  and adding it again.
- `COLLECTION` and `DECISIONS` in `wrangler.jsonc` must match the scope in
  `src/pages/comments/client-metadata.json.ts` at the top of the repository.
- Bluesky posts that link to a page appear below its comments, with their replies. They wait for
  approval like comments do, but likes and reposts on the linking posts count straight away. A page
  is checked when somebody visits, at most every 15 minutes. Posts Bluesky has moderated, and
  people who ask not to be shown to signed-out readers, are left out. Set `BLUESKY_URL` to `""` to
  turn this off.
- A comment has the same fields as in
  [CathalByrneGit/atproto-comments](https://github.com/CathalByrneGit/atproto-comments), under a
  different record name, so that either project's code can read the other's comments.
- Another site using this should pick record names under its own domain. Signing in lets a site
  write that type of record to your account, so with one shared name, any site could comment as
  you on all the others.
- Comments made with other apps are found through
  [Constellation](https://constellation.microcosm.blue), which can also be self-hosted. Set
  `BACKLINKS_URL` to `""` to do without.

## Change the Worker or the widget

```sh
pnpm check && pnpm test
```
