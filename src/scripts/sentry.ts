/** The part of analytics.ts that needs the Sentry SDK, in a file of its own so that it can load late. */
import {
  browserTracingIntegration,
  captureConsoleIntegration,
  captureException,
  flush,
  getGlobalScope,
  init,
  metrics,
} from "@sentry/browser";
import config from "../config.mjs";
import type { Attributes } from "./analytics";

/** What the Worker in workers/stats knows about this visitor. */
let visitor: Promise<{ firstToday?: boolean; country?: string }>;
let described: string[] = [];

export function start(early: unknown[]) {
  const client = init({
    dsn: config.sentryDsn,
    // To a path on this site, so that ad blockers leave it alone. See workers/stats.
    tunnel: true,
    integrations: [
      browserTracingIntegration(),
      // The gallery and the comments catch their errors and log them.
      captureConsoleIntegration({ levels: ["error"] }),
    ],
    tracesSampleRate: 1,
    // Browser extensions run on the page too.
    allowUrls: [/^https:\/\/([a-z]+\.)?byk\.im\//],
    // Addresses can carry sign-in and confirmation codes, and requests email addresses.
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: { request: { allow: ["user-agent"] }, response: false },
      httpBodies: [],
      urlQueryParams: { allow: ["album", "utm_source", "utm_medium", "utm_campaign"] },
    },
  });
  // The same path, which only the SDK knows.
  const path = client!.getOptions().tunnel!;
  visitor = fetch(path, { signal: AbortSignal.timeout(3000) })
    .then((response) => response.json())
    .catch(() => ({}));
  for (const problem of early) captureException(problem);
}

export async function pageView(attributes: Attributes, first: boolean) {
  // On the scope, so that errors, spans and other metrics from this page have these too.
  const scope = getGlobalScope();
  for (const name of described) scope.removeAttribute(name);
  described = Object.keys(attributes);
  scope.setAttributes(attributes);

  const { firstToday, country } = await visitor;
  if (country) scope.setAttribute("country", country);
  metrics.count("page_view", 1, { attributes: { first_today: first && firstToday === true } });
  // Now, because some browsers drop what is sent while somebody leaves the page.
  void flush();
}

export const count = (name: string, attributes: Attributes) =>
  metrics.count(name, 1, { attributes });
