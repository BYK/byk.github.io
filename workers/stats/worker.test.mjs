/** Runs the real Worker in workerd, with a pretend Sentry. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, beforeEach, test } from "node:test";
import { getTunnelPath } from "@sentry/core";
import { build } from "esbuild";
import { Miniflare, Response } from "miniflare";
import config from "../../src/config.mjs";

const ADDRESS = "203.0.113.7";
const PAGE = `https://byk.im${getTunnelPath(config.sentryDsn)}`;
let mf, sent;

before(async () => {
  const { outputFiles } = await build({
    entryPoints: ["worker.js"],
    bundle: true,
    write: false,
    format: "esm",
    conditions: ["workerd", "worker", "browser"],
    external: ["node:*", "cloudflare:*"],
    logLevel: "error",
  });
  mf = new Miniflare({
    modules: true,
    script: outputFiles[0].text,
    compatibilityDate: "2026-08-01",
    compatibilityFlags: ["nodejs_compat"],
    async outboundService(request) {
      sent.push({ url: request.url, headers: [...request.headers], body: await request.text() });
      return new Response("{}", { headers: { "x-sentry-rate-limits": "60::organization" } });
    },
  });
  await mf.ready;
});
beforeEach(() => (sent = []));
after(() => mf.dispose());

const get = (headers) => mf.dispatchFetch(PAGE, { headers });
/** Over a real connection, because the tunnel needs the content-length that browsers send. */
const post = async (dsn, headers) =>
  fetch(new URL(new URL(PAGE).pathname, await mf.ready), {
    method: "POST",
    body: `${JSON.stringify({ dsn })}\n{"type":"event"}\n{}`,
    headers,
  });

test("is routed to the path that the browser SDK uses", async () => {
  const wrangler = await readFile("wrangler.jsonc", "utf8");
  assert.ok(wrangler.includes(`"pattern": "${PAGE.replace("https://", "")}"`), PAGE);
});

test("tells a new visitor from one who was here today", async () => {
  const first = await get();
  assert.equal((await first.json()).firstToday, true);
  assert.equal(first.headers.get("cache-control"), "private, no-cache");

  const seen = first.headers.get("last-modified");
  assert.equal((await (await get({ "if-modified-since": seen })).json()).firstToday, false);

  const yesterday = new Date(Date.parse(seen) - 1000).toUTCString();
  assert.equal((await (await get({ "if-modified-since": yesterday })).json()).firstToday, true);
  assert.equal(sent.length, 0);
});

test("passes measurements on to our project without the visitor's address", async () => {
  const response = await post(config.sentryDsn, {
    "cf-connecting-ip": ADDRESS,
    "x-forwarded-for": ADDRESS,
    cookie: "secret=1",
    "user-agent": "Firefox",
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-sentry-rate-limits"), "60::organization");
  await response.text();
  assert.equal(sent.length, 1);
  const { host, pathname } = new URL(config.sentryDsn);
  assert.ok(sent[0].url.startsWith(`https://${host}/api${pathname}/envelope/`), sent[0].url);
  assert.match(sent[0].body, /"type":"event"/);
  assert.match(JSON.stringify(sent[0].headers), /Firefox/);
  assert.doesNotMatch(JSON.stringify(sent[0].headers), /203\.0\.113\.7|secret=1/);
});

test("refuses other projects", async () => {
  assert.equal((await post("https://abc@o1.ingest.us.sentry.io/3")).status, 403);
  assert.equal(sent.length, 0);
});
