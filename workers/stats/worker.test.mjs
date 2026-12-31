import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import config from "../../src/config.mjs";
import worker from "./worker.js";

const DSN = "https://abc@o1.ingest.us.sentry.io/2";
const URL = "https://byk.im/hello";
const realDsn = config.sentryDsn;
let sent;

beforeEach(() => {
  config.sentryDsn = DSN;
  sent = [];
  mock.method(globalThis, "fetch", async (url, init) => {
    sent.push({
      url: String(url),
      headers: new Headers(init.headers),
      body: await new Response(init.body).text(),
    });
    return new Response("{}", { headers: { "x-sentry-rate-limits": "60::organization" } });
  });
});
afterEach(() => {
  config.sentryDsn = realDsn;
  mock.restoreAll();
});

const post = (dsn, headers = {}) => {
  const body = `${JSON.stringify({ dsn })}\n{"type":"event"}\n{}`;
  return worker.fetch(
    new Request(URL, {
      method: "POST",
      body,
      headers: { "content-length": String(body.length), ...headers },
    }),
  );
};

test("tells a new visitor from one who was here today", async () => {
  const first = await worker.fetch(new Request(URL));
  assert.equal((await first.json()).firstToday, true);
  assert.equal(first.headers.get("cache-control"), "private, no-cache");

  const seen = first.headers.get("last-modified");
  const again = await worker.fetch(new Request(URL, { headers: { "if-modified-since": seen } }));
  assert.equal((await again.json()).firstToday, false);

  const yesterday = new Date(Date.parse(seen) - 1000).toUTCString();
  const nextDay = await worker.fetch(
    new Request(URL, { headers: { "if-modified-since": yesterday } }),
  );
  assert.equal((await nextDay.json()).firstToday, true);
});

test("passes measurements on to our project without the visitor's address", async () => {
  const response = await post(DSN, {
    "cf-connecting-ip": "203.0.113.7",
    "x-forwarded-for": "203.0.113.7",
    cookie: "a=b",
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-sentry-rate-limits"), "60::organization");
  assert.equal(sent.length, 1);
  assert.match(sent[0].url, /^https:\/\/o1\.ingest\.us\.sentry\.io\/api\/2\/envelope\//);
  assert.match(sent[0].body, /"type":"event"/);
  assert.doesNotMatch(JSON.stringify([...sent[0].headers]), /203\.0\.113\.7|a=b/);
});

test("refuses other projects, and everything while no project is set", async () => {
  assert.equal((await post("https://abc@o1.ingest.us.sentry.io/3")).status, 403);
  config.sentryDsn = "";
  assert.equal((await post(DSN)).status, 500);
  assert.equal(sent.length, 0);
});
