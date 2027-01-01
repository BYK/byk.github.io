# comments.byk.im

The Cloudflare Worker behind the comments on blog posts, photo albums and photos. Comments
are attached to the page's [standard.site](https://standard.site) document. People with an atproto
(Bluesky) account keep theirs as records in that account. Everybody else can comment with a name and
an email address, and those comments live in this Worker's database. The Worker keeps a cache of the ones for this site, decides which to show, and serves the widget (`widget/`) to every page.

## Record types

- A comment is a `garden.msg.post` from [thread-lexicon](https://github.com/erlend-sh/thread-lexicon),
  whose `thread` is the document. The lexicon is a draft, so its fields may still change.
- A comment on a passage also has a `target`, which garden.msg doesn't define. It has the shape that
  [Margin](https://margin.at) uses in `at.margin.note`: the page as `source`, and a
  `TextQuoteSelector` with the `exact` text and a little of what comes before and after it. Apps
  that don't know it show an ordinary comment on the page.
- Notes that people leave on a page with Margin count as comments too. Highlights without a note
  don't, and neither do replies made in Margin.
- Hiding a comment is a `garden.msg.override`.
- Approving or blocking a person is our own `im.byk.commentDecision` (see `lexicons/`), because
  garden.msg has nothing for that yet.
- The record names are shared, so any site you sign in to for comments could post one as you
  elsewhere. That is the price of comments that other apps can show.

## People without an atproto account

They give a name and an email address, which is never shown. The comment is saved right away and
always waits for approval at first. Then they can confirm that the address is theirs:

- Until they do, approving covers that one comment only, because anybody can type any address.
- Once they have, they can delete their comments, their Gravatar picture shows, and approving them
  covers what they write from then on. Comments that used the address before are listed, and they say
  which ones they wrote. The others are deleted.
- The email also has a way to say "this wasn't me", which deletes the comments and stops the emails.

There is one kind of proof, from the
[Email Verification Protocol](https://datatracker.ietf.org/doc/draft-hardt-email-verification/), and
several ways to get it. `widget/email.ts` is the shim that makes them look the same:

| Address | How it is confirmed |
| --- | --- |
| Gmail, in Chrome | Chrome does it while the comment is posted, if the site is in Chrome's trial |
| Gmail and Google Workspace | Signing in with Google |
| Outlook, Hotmail, Live, MSN and Microsoft 365 | Signing in with Microsoft |
| Anything else, or if they prefer | A link in an email |

Mail servers (MX records) only suggest which provider to try. The provider then has to vouch for
that exact address, by the rules in `owns` in `src/providers.ts`. If it can't, a link is offered.

Each way works once it is set up, and is left out until then:

- **Google**: in the [Google Cloud console](https://console.cloud.google.com/auth/clients), make an
  OAuth client of type "Web application" with the redirect URI
  `https://comments.byk.im/email/callback`. Then
  `npx wrangler secret put GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.
- **Microsoft**: in the [Entra admin center](https://entra.microsoft.com), register an application for
  accounts in any directory and personal Microsoft accounts, with the same redirect URI (platform
  "Web"). Under "Token configuration", add the optional ID token claim `email`. Add
  `xms_edov` too, in the app manifest, or Microsoft 365 addresses get a link instead. Then set the
  secrets `MICROSOFT_CLIENT_ID` and `MICROSOFT_CLIENT_SECRET`.
- **Email**: in Loops, publish a transactional email with the data variables `link` and `page`. Put its
  id in `LOOPS_TEMPLATE` in `wrangler.jsonc`, and an API key in the secret `LOOPS_API_KEY`. For sign-ups,
  publish another with only `link`, and put its id in `LOOPS_SIGNUP_TEMPLATE`. At most 50 are sent a day,
  and an address gets one a day, or two if one of them is for signing up.
- **Chrome**: join the Email Verification
  [origin trial](https://developer.chrome.com/origintrials/) for `https://byk.im`, and put the token in
  `chromeTrialToken` in `src/config.mjs` at the top of the repository.

The browser remembers the address, and the site's email sign-up form shares it (`getEmail` and
`setEmail` in `widget/email.ts`), so nobody types it twice. A remembered address proves nothing, so
the comment still needs confirming.

Somebody can be signed in with an account and use an email address too. If the account has that same
address, the site treats them as one person, and comments come from the account. If not, the sign-up
form asks. Signing in asks for `account:email` for this, which people can turn off.

Anybody can run an account server that claims any address, so that alone proves nothing. The Worker
only keeps a link (`src/links.ts`) once the address is confirmed and the browser has shown that the
account is theirs too. For that it asks the account's server for a token that names this Worker
(`src/vouch.ts`), which is atproto's usual way to tell a service who somebody is. Nothing is written to the
account. It needs a permission (`src/service.ts`) that covers this Worker and this one method, and
Bluesky describes it as "Authenticate". From then on, signing in with the account also signs them in with
the address, in any browser. Links are private, and unlinking deletes them.

Signing up for emails goes through this Worker too (`signUp` in `src/people.ts`), so confirming once is
enough for both. Somebody who already confirmed is added to Loops at once. Anybody else gets a link
that covers the sign-up and their comments, and the page it opens asks before signing them up.
If the Worker can't send that link, the form posts to Loops, which sends its own. That one can't
confirm comments, because Loops doesn't tell the site which browser it was opened in.

Unconfirmed comments that aren't approved within 90 days are deleted, and so are addresses that are
no longer in use.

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

## Passages

`<site-comments passages="selector">` lets readers select text in that element and comment on it.
The site does this for blog posts. Reading and writing both happen on a card next to the passage: beside
the text if there is room, under the passage if not, and at the bottom of the screen on a phone. The same
comments are also in the list under the post. The passage is looked up by its text, ignoring spaces, so
small edits elsewhere in the post do no harm. If the passage itself is rewritten, the comment stays
in the list with its quote but is no longer highlighted. Set `--comments-highlight` on the page's
root element to change the colour, and `--comments-highlight-active` for the passage whose card is open.

## Moderate

Sign in as `byk.im` at <https://byk.im/comments/>. Someone's first comment waits there. Approving
the person lets them post freely from then on, on the blog and the gallery alike.

Approvals, hides and blocks are records in the owner's account. That is why there is no admin
password. They are public, like everything on atproto, and so are hidden comments from atproto
accounts: this controls what the site shows, not what exists.

Comments from people without an account are different. Before approval only the owner can read them.
The owner's account server vouches for them, the same way as for links (`src/owner.ts`).
They also exist nowhere else, so the `comments`, `people` and `links` tables can't be rebuilt.
Everything else in the database can.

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
- Margin notes are found the same way as comments from other apps, below. Set `NOTES` to `""` to
  leave them out.
- Profile pictures pass through the Worker and are cached for a day, so reading a page tells nobody
  else about it.
- Comments made with other apps are found through
  [Constellation](https://constellation.microcosm.blue), which can also be self-hosted. Set
  `BACKLINKS_URL` to `""` to do without.

## Change the Worker or the widget

```sh
pnpm check && pnpm test
```
