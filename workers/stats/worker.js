/**
 * Helps the blog count its readers in Sentry, at a path that the SDK derives from the DSN. See
 * src/scripts/analytics.ts.
 *
 *   POST  passes what the browser measured on to our Sentry project, and to no other. The browser
 *         half of this is `tunnel: true`.
 *   GET   says whether this browser has been here today, and which country it is in
 *
 * Nothing is stored here. The browser keeps the answer to GET in its cache with today's date on
 * it, and sends that date back the next time it asks. Counterscale counts visitors the same way.
 */
import { serveTunnelIntegration, withSentry } from "@sentry/cloudflare";
import config from "../../src/config.mjs";

/** The tunnel would pass the visitor's address on to Sentry from any of these. */
const ADDRESS_HEADERS = ["cf-connecting-ip", "x-forwarded-for", "x-vercel-forwarded-for"];

const app = withSentry(
  () => ({
    dsn: config.sentryDsn,
    // Answers every POST to the tunnel, before the handler below sees it.
    integrations: [serveTunnelIntegration()],
    // Errors in this Worker are reported too, but not who caused them.
    dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [] },
  }),
  {
    fetch(request) {
      if (request.method === "GET") return greet(request);
      return new Response("Method not allowed", { status: 405 });
    },
  },
);

export default {
  fetch(request, env, ctx) {
    const headers = new Headers(request.headers);
    for (const name of ADDRESS_HEADERS) headers.delete(name);
    return app.fetch(new Request(request, { headers }), env, ctx);
  },
};

function greet(request) {
  const today = new Date().setUTCHours(0, 0, 0, 0);
  const lastSeen = Date.parse(request.headers.get("if-modified-since") ?? "");
  return Response.json(
    { firstToday: !(lastSeen >= today), country: request.cf?.country },
    {
      headers: {
        "last-modified": new Date(today).toUTCString(),
        // Keep it, but ask every time.
        "cache-control": "private, no-cache",
      },
    },
  );
}
