import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";
import { freeName, missing, readPost, slugify, writePost } from "./post.ts";

const folder = new URL("../../content/posts/", import.meta.url);

test("every post survives being opened and saved", async () => {
  for (const file of await readdir(folder)) {
    const source = await readFile(new URL(file, folder), "utf8");
    const { fields, body } = readPost(source);
    assert.ok(fields.title && fields.intro && fields.slug && /^\d{4}-\d\d-\d\d$/.test(fields.pubDate), file);
    assert.equal(writePost(fields, body, source), `${source.trimEnd()}\n`, file);
  }
});

test("an edit leaves the other details as they were written", () => {
  const source = `---\npubDate: 2025-01-01\nauthor: byk\ntitle: 'It: works'\nextra: "yes"\nslug: a\n---\n\nText\n`;
  const { fields, body } = readPost(source);
  assert.equal(
    writePost({ ...fields, tag: "ai" }, body, source),
    `---\npubDate: 2025-01-01\nauthor: byk\ntitle: 'It: works'\nextra: "yes"\nslug: a\ntag: ai\n---\n\nText\n`,
  );
});

test("a new post reads back as it was written", () => {
  const fields = {
    title: `"Quotes": # and 'more' - ${"long ".repeat(30)}end`,
    intro: "true",
    tag: "123",
    pubDate: "2027-01-02",
    slug: "a-b",
    image: "a.webp",
  };
  const source = writePost(fields, "Text\n\n---\n\nMore");
  assert.deepEqual(readPost(source), { fields, body: "Text\n\n---\n\nMore\n" });
  assert.match(source, /^author: byk$/m);
  assert.match(source, /^pubDate: 2027-01-02$/m);
  assert.match(source, /^image: \.\.\/\.\.\/assets\/a\.webp$/m);
  assert.match(source, /^tag: "123"$/m);
});

test("names", () => {
  assert.equal(slugify("Şu çılgın Türkler! It's 2027"), "su-cilgin-turkler-its-2027");
  assert.equal(freeName("cat", "webp", ["Cat.webp", "cat-2.webp"]), "cat-3.webp");
});

test("what is missing", () => {
  const fields = { title: "A", intro: "B", tag: "c", pubDate: "", slug: "a", image: "a.webp" };
  assert.deepEqual(missing(fields, "Text"), []);
  assert.equal(missing({ ...fields, image: "", slug: "No Good" }, " ").length, 3);
});
