/**
 * byk.im/hello: helps the blog count its readers in Sentry. See src/scripts/analytics.ts.
 *
 *   GET   says whether this browser has been here today, and which country it is in
 *   POST  passes what the browser measured on to our Sentry project, and to no other
 *
 * Nothing is stored here. The browser keeps the answer to GET in its cache with today's date on
 * it, and sends that date back the next time it asks. Counterscale counts visitors the same way.
 */
import { handleTunnelRequest } from "@sentry/core";
import config from "../../src/config.mjs";

/** Sentry would accept the visitor's address in any of these. */
const ADDRESS_HEADERS = [
  "cf-connecting-ip",
  "cf-connecting-ipv6",
  "x-forwarded-for",
  "x-real-ip",
  "forwarded",
];

export default {
  async fetch(request) {
    if (request.method === "GET") return greet(request);
    if (request.method === "POST") return pass(request);
    return new Response("Method not allowed", { status: 405 });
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

function pass(request) {
  const headers = new Headers(request.headers);
  for (const name of ADDRESS_HEADERS) headers.delete(name);
  return handleTunnelRequest(new Request(request, { headers }), {
    allowedDsns: config.sentryDsn ? [config.sentryDsn] : [],
  });
}
