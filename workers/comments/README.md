# comments.byk.im

The Cloudflare Worker behind the comments on blog posts, photo albums and photos. Each comment is
a record in the commenter's own atproto (Bluesky) account, attached to the page's
[standard.site](https://standard.site) document. The Worker keeps a cache of the ones for this site, decides which to show, and serves the widget (`widget/`) to every page.

## Record types

- A comment is a `garden.msg.post` from [thread-lexicon](https://github.com/erlend-sh/thread-lexicon),
  whose `thread` is the document. The lexicon is a draft, so its fields may still change.
- Hiding a comment is a `garden.msg.override`.
- Approving or blocking a person is our own `im.byk.commentDecision` (see `lexicons/`), because
  garden.msg has nothing for that yet.
- The record names are shared, so any site you sign in to for comments could post one as you
  elsewhere. That is the price of comments that other apps can show.

## Pages and their documents

A page says which document is its own with `<link rel="site.standard.document">`, and that is all it
needs to be open for comments. The document can come later, because its address is known before.

The blog's deploy writes the documents for posts. Albums and photos change without a deploy, so
their share pages ask this Worker to do it, with a `<meta name="site-comments:record">` tag. It
writes an album's document the first time somebody opens the album, and a photo's once the photo
has a comment to show. It looks at each page again about once a day, follows changes, and deletes
what it wrote if the page is gone.

For that, the owner connects their account once, at <https://byk.im/comments/>. The permission
covers standard.site documents and images only. It is kept in the `oauth` table, and can be
withdrawn in the account's settings. Until then everything else works, and the documents follow
later.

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
- `COLLECTION`, `OVERRIDES` and `DECISIONS` in `wrangler.jsonc` must match the scope in
  `src/pages/comments/client-metadata.json.ts` at the top of the repository.
- Bluesky posts that link to a page appear below its comments, with their replies. They wait for
  approval like comments do, but likes and reposts on the linking posts count straight away. A page
  is checked when somebody visits, at most every 15 minutes. Posts Bluesky has moderated, and
  people who ask not to be shown to signed-out readers, are left out. Set `BLUESKY_URL` to `""` to
  turn this off.
- Comments made with other apps are found through
  [Constellation](https://constellation.microcosm.blue), which can also be self-hosted. Set
  `BACKLINKS_URL` to `""` to do without.

## Change the Worker or the widget

```sh
pnpm check && pnpm test
```
