/** A post as a file in the repository: YAML between two `---` lines, then Markdown. */
import { Document, parseDocument } from "yaml";

export const POSTS = "src/content/posts";
export const ASSETS = "src/assets";
/** How a post points to a file in ASSETS. */
const TO_ASSETS = "../../assets/";

export interface Fields {
  title: string;
  intro: string;
  tag: string;
  /** Like 2027-01-31. Empty means the day it is published. */
  pubDate: string;
  slug: string;
  /** File name in ASSETS. */
  image: string;
}

export const EMPTY: Fields = { title: "", intro: "", tag: "", pubDate: "", slug: "", image: "" };

const HEAD = /^---[ \t]*\n([\s\S]*?\n)---[ \t]*\n/;

export const assetUrl = (name: string) => TO_ASSETS + name;
/** The file name in an address like ../../assets/cat.webp, or null for other addresses. */
export const assetName = (url: string) => {
  if (!url.startsWith(TO_ASSETS)) return null;
  try {
    return decodeURIComponent(url.slice(TO_ASSETS.length));
  } catch {
    return null;
  }
};

export function readPost(source: string): { fields: Fields; body: string } {
  const head = HEAD.exec(source);
  if (!head) throw new Error("This file doesn't start with the details of a post.");
  const data = (parseDocument(head[1]).toJS() ?? {}) as Record<string, unknown>;
  const text = (name: string) => String(data[name] ?? "");
  return {
    fields: {
      title: text("title"),
      intro: text("intro"),
      tag: text("tag"),
      pubDate: text("pubDate").slice(0, 10),
      slug: text("slug"),
      image: assetName(text("image")) ?? text("image"),
    },
    body: source.slice(head[0].length).replace(/^\n+/, ""),
  };
}

/** Changes only what differs from `original`, so that the history on GitHub shows just the edit. */
export function writePost(fields: Fields, body: string, original?: string): string {
  const head = original === undefined ? null : HEAD.exec(original);
  const before = head && readPost(original!).fields;
  const data = head ? parseDocument(head[1]) : new Document({ pubDate: "", author: "byk" });
  for (const name of ["pubDate", "tag", "title", "intro", "slug", "image"] as const) {
    if (before?.[name] === fields[name]) continue;
    if (fields[name]) data.set(name, name === "image" ? assetUrl(fields.image) : fields[name]);
    else data.delete(name);
  }
  const gap = head ? /^\n*/.exec(original!.slice(head[0].length))![0] : "\n";
  // Written out again, even an unchanged head can look different.
  const same = before && Object.keys(EMPTY).every((name) => before[name as keyof Fields] === fields[name as keyof Fields]);
  const top = same ? head![0] : `---\n${data.toString({ lineWidth: 0 })}---\n`;
  return `${top}${gap}${body.trimEnd()}\n`;
}

/** "Şu çılgın Türkler!" becomes "su-cilgin-turkler". */
export const slugify = (text: string) =>
  text
    .normalize("NFD")
    .replace(/[\u0300-\u036f'’]/g, "")
    .replace(/ı/g, "i")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60)
    .replace(/-$/, "");

/** `name.ext`, or `name-2.ext` and so on if that is taken. */
export function freeName(name: string, extension: string, taken: Iterable<string>): string {
  const names = new Set([...taken].map((other) => other.toLowerCase()));
  for (let count = 1; ; count++) {
    const candidate = `${name}${count > 1 ? `-${count}` : ""}.${extension}`;
    if (!names.has(candidate)) return candidate;
  }
}

/** The day where the writer is, like 2027-01-31. */
export const day = (date = new Date()) =>
  [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((part) => String(part).padStart(2, "0"))
    .join("-");

/** What a post still needs before it can be published. */
export function missing(fields: Fields, body: string): string[] {
  return [
    !fields.title.trim() && "a title",
    !fields.intro.trim() && "an intro",
    !fields.tag.trim() && "a tag",
    !fields.image && "a cover image",
    !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(fields.slug) && "an address made of small letters, numbers and dashes",
    !body.trim() && "some text",
  ].filter((item) => item !== false);
}
