/**
 * Counts page views in Sentry, and has it collect errors and page speed. Stores nothing about the
 * visitor and sets no cookies. Off until `sentryDsn` is set, and only ever runs on the real site.
 */
import config from "../config.mjs";

export type Attributes = Record<string, string | boolean>;

const on =
  Boolean(config.sentryDsn) &&
  location.origin === config.url &&
  !navigator.webdriver &&
  !/bot|crawl|spider|slurp|headless/i.test(navigator.userAgent);

/** What went wrong before Sentry was there to notice. */
const early: unknown[] = [];
let waiting = Promise.resolve();
let sdk: Promise<typeof import("./sentry")> | undefined;

/** Sentry is bigger than everything else on the page, so it waits until the page has loaded. */
function load() {
  return (sdk ??= new Promise<unknown>((resolve) => {
    if (document.readyState === "complete") resolve(null);
    else addEventListener("load", resolve, { once: true });
  }).then(() => import("./sentry")));
}

/** One at a time, so that everything is counted under the page it happened on. */
function send(job: (sentry: typeof import("./sentry")) => unknown) {
  if (!on) return;
  waiting = waiting
    .then(load)
    .then(job)
    // An ad blocker or a bad connection. The page works without this.
    .then(
      () => {},
      () => {},
    );
}

/** Adds one to a Sentry metric. The page is included. */
export const count = (name: string, attributes: Attributes = {}) =>
  send((sentry) => sentry.count(name, attributes));

let views = 0;

function pageView(shownAgain = false) {
  const page = describePage();
  const first = views++ === 0;
  const { type } = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming;
  const arrived =
    first && !shownAgain && type === "navigate" ? describeArrival() : { visit: false };
  send((sentry) => sentry.pageView({ page, ...arrived }, first));
}

/** Albums share one page, with their name after the question mark. */
function describePage() {
  const path = location.pathname.replace(/\/?$/, "/");
  const album = path === "/photos/" && new URLSearchParams(location.search).get("album");
  return album ? `${path}${album}/` : path;
}

/** How somebody got here, unless they came from another page of the blog. */
function describeArrival(): Attributes {
  const from = document.referrer
    ? new URL(document.referrer).hostname.replace(/^www\./, "")
    : "direct";
  if (from === location.hostname) return { visit: false };
  const arrival: Attributes = { visit: true, referrer: from };
  for (const [name, value] of new URLSearchParams(location.search)) {
    if (/^utm_(source|medium|campaign)$/.test(name) && value) arrival[name] = value;
  }
  return arrival;
}

if (on) {
  const { error } = console;
  const uncaught = (event: ErrorEvent) => early.push(event.error ?? event.message);
  const unhandled = (event: PromiseRejectionEvent) => early.push(event.reason);
  addEventListener("error", uncaught);
  addEventListener("unhandledrejection", unhandled);
  console.error = (...args) => {
    early.push(args.find((arg) => arg instanceof Error) ?? args.join(" "));
    error(...args);
  };
  send((sentry) => {
    removeEventListener("error", uncaught);
    removeEventListener("unhandledrejection", unhandled);
    console.error = error;
    sentry.start(early);
  });

  // Runs on the first load and after every view transition.
  document.addEventListener("astro:page-load", () => pageView());
  // Back to a page that the browser had kept as it was.
  addEventListener("pageshow", (event) => event.persisted && pageView(true));
}
