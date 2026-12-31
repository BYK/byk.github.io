#!/usr/bin/env node
/**
 * Draft an email in Loops (https://loops.so) for each new post, styled like the
 * site. It never sends: review the draft in Loops, pick the audience and send.
 *
 *   pnpm build
 *   LOOPS_API_KEY=... node scripts/draft-post-email.mjs
 *   node scripts/draft-post-email.mjs --print <slug>   # only show the markup
 *
 * Posts are read from the build manifest (dist/standard-site.json). Only posts
 * from the last MAX_AGE_DAYS count as new, and a post that already has a
 * campaign is skipped, so re-running is safe.
 */

import { readFile } from "node:fs/promises";
import { argv } from "node:process";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const API = "https://app.loops.so/api/v1";
const API_KEY = process.env.LOOPS_API_KEY;
const DIST_URL = new URL("../dist/", import.meta.url);
const SITE_URL = "https://byk.im";
const FROM_NAME = "BYK";
const FROM_USER = "no-reply"; // Loops adds the sending domain.
const REPLY_TO = "ben@byk.im";
const MAX_AGE_DAYS = 14;

// Palette from src/css/style.css.
const STYLE = {
  backgroundColor: "#f7f6ff",
  backgroundXPadding: "16",
  backgroundYPadding: "32",
  bodyColor: "#ffffff",
  bodyXPadding: "32",
  bodyYPadding: "32",
  bodyFontFamily: "Inter",
  bodyFontCategory: "sans-serif",
  borderRadius: "15",
  textBaseColor: "#33596d",
  textBaseFontSize: "17",
  textBaseLineHeight: "160",
  textLinkColor: "#003049",
  heading1Color: "#000e14",
  heading1FontSize: "32",
  heading1LineHeight: "120",
  dividerColor: "#ffb4b4",
  dividerBorderWidth: "2",
  buttonBodyColor: "#003049",
  buttonTextColor: "#ffffff",
  buttonTextFormat: "1",
  buttonTextFontSize: "16",
  buttonBodyXPadding: "24",
  buttonBodyYPadding: "14",
  buttonBorderRadius: "24",
};

const escape = (text) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

/** The email body in LMX, Loops' markup. `post` is a manifest document record. */
export function renderEmail(post, imageUrl) {
  const url = escape(new URL(post.path, SITE_URL).href);
  const style = Object.entries(STYLE)
    .map(([name, value]) => `${name}="${value}"`)
    .join(" ");
  const date = new Date(post.publishedAt).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
  const meta = [...(post.tags ?? []).map((tag) => `#${tag}`), date].join(" · ");

  return [
    `<Style ${style} />`,
    `<Paragraph fontSize="15"><Link href="${SITE_URL}"><Strong>Read at BYK's</Strong></Link></Paragraph>`,
    `<Divider />`,
    imageUrl &&
      `<Image src="${escape(imageUrl)}" alt="" href="${url}" width="536" borderRadius="15" paddingTop="16" paddingBottom="8" />`,
    `<H1 paddingTop="16">${escape(post.title)}</H1>`,
    `<Paragraph fontSize="14">${escape(meta)}</Paragraph>`,
    post.description && `<Paragraph>${escape(post.description)}</Paragraph>`,
    `<Button href="${url}" align="left" paddingTop="16" paddingBottom="16">Read the post</Button>`,
  ]
    .filter(Boolean)
    .join("\n");
}

/** Posts published in the last MAX_AGE_DAYS that have no campaign yet. */
export function postsToDraft(posts, campaignNames, now = Date.now()) {
  const oldest = now - MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
  return posts.filter(
    (post) =>
      Date.parse(post.publishedAt) >= oldest &&
      !campaignNames.has(campaignName(post)),
  );
}

export const campaignName = (post) => `Post: ${post.path}`;

async function loops(method, path, body) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${API_KEY}`,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body && JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(
      `${method} ${path} -> ${response.status}: ${await response.text()}`,
    );
  }
  return response.status === 204 ? undefined : response.json();
}

async function listCampaignNames() {
  const names = new Set();
  let cursor;
  do {
    const query = new URLSearchParams({ perPage: "50" });
    if (cursor) query.set("cursor", cursor);
    const page = await loops("GET", `/campaigns?${query}`);
    for (const campaign of page.data) names.add(campaign.name);
    cursor = page.pagination.nextCursor;
  } while (cursor);
  return names;
}

/** Loops only shows images it hosts, and Outlook can't show WebP. */
async function uploadCover(cover) {
  const image = await sharp(fileURLToPath(new URL(cover.path, DIST_URL)))
    .resize(1072, 536, { fit: "cover" })
    .flatten({ background: "#ffffff" })
    .jpeg({ quality: 82 })
    .toBuffer();
  const { emailAssetId, presignedUrl } = await loops("POST", "/uploads", {
    contentType: "image/jpeg",
    contentLength: image.length,
  });
  const response = await fetch(presignedUrl, {
    method: "PUT",
    headers: { "content-type": "image/jpeg" },
    body: image,
  });
  if (!response.ok) throw new Error(`image upload -> ${response.status}`);
  return (await loops("POST", `/uploads/${emailAssetId}/complete`)).finalUrl;
}

async function draft({ record: post, coverImage }) {
  const imageUrl = coverImage && (await uploadCover(coverImage));
  const campaign = await loops("POST", "/campaigns", {
    name: campaignName(post),
  });
  try {
    await loops("POST", `/email-messages/${campaign.emailMessageId}`, {
      expectedRevisionId: campaign.emailMessageContentRevisionId,
      subject: post.title,
      previewText: post.description ?? "",
      fromName: FROM_NAME,
      fromEmail: FROM_USER,
      replyToEmail: REPLY_TO,
      lmx: renderEmail(post, imageUrl),
    });
  } catch (error) {
    // An empty draft would make the next run skip this post.
    await loops("DELETE", `/campaigns/${campaign.id}`);
    throw error;
  }
  console.log(`✓ drafted "${post.title}": ${campaign.url}`);
}

async function main() {
  const { documents } = JSON.parse(
    await readFile(new URL("standard-site.json", DIST_URL), "utf8"),
  );

  if (argv[2] === "--print") {
    const found = documents.find((d) => d.record.path === `/posts/${argv[3]}/`);
    if (!found) throw new Error(`no post with slug "${argv[3]}"`);
    console.log(renderEmail(found.record, found.coverImage?.path));
    return;
  }

  if (!API_KEY) {
    console.log("LOOPS_API_KEY is not set, so no emails were drafted.");
    return;
  }

  const fresh = postsToDraft(
    documents.map((document) => document.record),
    await listCampaignNames(),
  );
  for (const document of documents) {
    if (fresh.includes(document.record)) await draft(document);
  }
  if (fresh.length === 0) console.log("✓ no new posts to draft");
}

if (argv[1] && fileURLToPath(import.meta.url) === argv[1]) {
  main().catch((error) => {
    console.error(`✗ ${error.message}`);
    process.exit(1);
  });
}
