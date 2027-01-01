import config from "../../config.mjs";
import { signInScope } from "../../../workers/comments/src/service";

// Tells people's atproto servers which site is asking them to sign in, and what
// it may write to their account. Its own address is the site's client ID.

// Must match COLLECTION, OVERRIDES and DECISIONS in workers/comments/wrangler.jsonc.
const COLLECTIONS = ["garden.msg.post", "garden.msg.override", "im.byk.commentDecision"];

export function GET() {
  const metadata = {
    client_id: new URL("/comments/client-metadata.json", config.url).href,
    client_name: config.title,
    client_uri: config.url,
    redirect_uris: [new URL("/comments/", config.url).href],
    scope: [
      "atproto",
      // To recognise people who also signed up for emails. They can turn it off when they sign in.
      "account:email",
      // To show our server whose account it is, so that it can remember that the two belong together,
      // and so that the site owner can moderate.
      signInScope(config.comments),
      ...COLLECTIONS.map((c) => `repo:${c}?action=create&action=delete`),
    ].join(" "),
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    application_type: "web",
    dpop_bound_access_tokens: true,
  };

  return new Response(`${JSON.stringify(metadata, null, 2)}\n`, {
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}
