/**
 * /write: the list of posts, and the editor with ?post=<file> or ?draft=<key>. Every change is kept
 * in this browser as it is typed (drafts.ts) and goes to GitHub only when asked (github.ts).
 */
import { navigate } from "astro:transitions/client";
import config from "../../config.mjs";
import { allDrafts, deleteDraft, getDraft, saveDraft, type Draft } from "./drafts";
import type { CommandName, Editor } from "./editor";
import {
  Changed,
  SignedOut,
  deleteBranch,
  getOverview,
  getProgress,
  getToken,
  newTokenUrl,
  publish,
  rawAsset,
  save,
  signIn,
  signOut,
  site,
  type PullRequest,
  type RemotePost,
} from "./github";
import { ACCEPT, shrink } from "./images";
import {
  EMPTY,
  POSTS,
  assetName,
  assetUrl,
  day,
  freeName,
  missing,
  readPost,
  slugify,
  writePost,
  type Fields,
} from "./post";

const POLL = 10_000;
const AUTOSAVE = 400;
const NEW = "new-";

const readable = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric" });

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const pageOf = (post: string) => `/write/?post=${encodeURIComponent(post)}`;

export async function showWrite(root: HTMLElement) {
  const find = <T extends HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
  const params = new URLSearchParams(location.search);
  const message = find("[data-message]");

  const show = (name: "sign-in" | "list" | "edit" | null) => {
    for (const view of root.querySelectorAll<HTMLElement>("[data-view]")) view.hidden = view.dataset.view !== name;
  };
  const say = (text: string) => {
    message.textContent = text;
    message.hidden = !text;
  };

  function askToSignIn(reason = "") {
    show("sign-in");
    say(reason);
    find<HTMLAnchorElement>("[data-new-token]").href = newTokenUrl;
    const form = find<HTMLFormElement>("[data-view='sign-in'] form");
    const button = form.querySelector("button")!;
    form.onsubmit = async (event) => {
      event.preventDefault();
      button.disabled = true;
      say("Checking…");
      try {
        await signIn(form.token.value.trim());
        form.reset();
        document.dispatchEvent(new Event("write:signed-in"));
        await start();
      } catch (error) {
        say(messageOf(error));
      } finally {
        button.disabled = false;
      }
    };
  }

  async function start() {
    if (!getToken()) return askToSignIn();
    show(null);
    say("Loading…");
    try {
      const post = params.get("post");
      const draft = params.get("draft");
      if (post || draft) await showEditor(root, (post ?? draft)!, show, say, askToSignIn);
      else await showList();
    } catch (error) {
      if (error instanceof SignedOut) {
        signOut();
        return askToSignIn(error.message);
      }
      say(messageOf(error));
    }
  }

  async function showList() {
    const local = await allDrafts().catch(() => []);
    let posts: RemotePost[] = [];
    let problem = "";
    try {
      ({ posts } = await getOverview());
    } catch (error) {
      if (error instanceof SignedOut) throw error;
      problem = `${messageOf(error)} ${local.length ? "These are the posts on this device." : ""}`;
    }
    const drafts = new Map(local.map((draft) => [draft.key, draft]));
    const entries = posts.map((post) => {
      const draft = drafts.get(post.file);
      drafts.delete(post.file);
      const fields = draft?.fields ?? readPost(post.source).fields;
      const state = draft
        ? "Changed on this device"
        : post.branch?.pullRequest
          ? "Being published"
          : post.branch
            ? post.published ? "Changes saved on GitHub" : "Draft on GitHub"
            : "";
      const at = draft?.savedAt ?? (post.branch ? Date.parse(post.branch.savedAt) : 0);
      return { href: pageOf(post.file), fields, state, at };
    });
    for (const draft of drafts.values()) {
      const href = draft.key.startsWith(NEW) ? `/write/?draft=${draft.key}` : pageOf(draft.key);
      entries.push({ href, fields: draft.fields, state: draft.base.published ? "Changed on this device" : "Draft on this device", at: draft.savedAt });
    }
    // What is being worked on comes first.
    entries.sort((a, b) => b.at - a.at || b.fields.pubDate.localeCompare(a.fields.pubDate));

    const template = find<HTMLTemplateElement>("[data-entry]");
    find("[data-posts]").replaceChildren(
      ...entries.map(({ href, fields, state }) => {
        const item = template.content.cloneNode(true) as DocumentFragment;
        item.querySelector("a")!.href = href;
        item.querySelector("[data-title]")!.textContent = fields.title || "Untitled";
        item.querySelector("[data-detail]")!.textContent =
          state || (fields.pubDate ? readable.format(new Date(`${fields.pubDate}T12:00`)) : "");
        item.querySelector("[data-detail]")!.classList.toggle("is-changed", Boolean(state));
        return item;
      }),
    );
    find<HTMLAnchorElement>("[data-new]").href = `/write/?draft=${NEW}${Date.now()}`;
    find("[data-sign-out]").onclick = () => {
      signOut();
      document.dispatchEvent(new Event("write:signed-in"));
      askToSignIn("Signed out. Drafts on this device are still here.");
    };
    show("list");
    say(problem);
  }

  await start();
}

let leave: AbortController | undefined;

async function showEditor(
  root: HTMLElement,
  key: string,
  show: (name: "edit") => void,
  say: (text: string) => void,
  askToSignIn: (reason: string) => void,
) {
  const view = root.querySelector<HTMLElement>("[data-view='edit']")!;
  const find = <T extends HTMLElement>(selector: string) => view.querySelector<T>(selector)!;
  const form = find<HTMLFormElement>("form");
  const status = find("[data-status]");
  const bar = find("[data-bar]");
  const tools = find("[data-tools]");
  const saveButton = find<HTMLButtonElement>("[data-save]");
  const publishButton = find<HTMLButtonElement>("[data-publish]");
  const discardButton = find<HTMLButtonElement>("[data-discard]");
  const deleteButton = find<HTMLButtonElement>("[data-delete]");
  const slugInput = form.elements.namedItem("slug") as HTMLInputElement;

  // Also when somebody had to sign in again in the middle of writing.
  leave?.abort();
  const leaving = (leave = new AbortController());
  const { signal } = leaving;
  document.addEventListener("astro:before-swap", () => leaving.abort(), { once: true });

  const [kept, overview] = await Promise.all([
    getDraft(key).catch(() => undefined),
    getOverview().catch((error) => {
      if (error instanceof SignedOut) throw error;
      return error as Error;
    }),
  ]);
  // Without GitHub, what is on this device can still be written on.
  if (overview instanceof Error && !kept && !key.startsWith(NEW)) throw overview;
  let github = overview instanceof Error ? null : overview;
  let remote = github?.posts.find((post) => post.file === key);
  if (!remote && !kept && !key.startsWith(NEW)) throw new Error("There is no such post.");
  const { createEditor } = await import("./editor");
  if (signal.aborted) return;

  const fromRemote = (post: RemotePost): Draft => {
    const { fields, body } = readPost(post.source);
    // A draft gets the day it is published, unless another one was chosen.
    if (!post.published && post.branch && fields.pubDate === day(new Date(post.branch.savedAt))) {
      fields.pubDate = "";
    }
    return {
      key: post.file,
      fields,
      body,
      images: {},
      base: { source: post.source, published: post.published, branch: post.branch?.commit },
      savedAt: 0,
    };
  };
  const draft: Draft =
    kept ?? (remote ? fromRemote(remote) : { key, fields: { ...EMPTY }, body: "", images: {}, base: {}, savedAt: 0 });
  let onDevice = Boolean(kept);
  let chosenSlug = Boolean(draft.fields.slug) && draft.fields.slug !== slugify(draft.fields.title);
  let busy = false;
  const isPublished = () => Boolean(draft.base.published);
  const isOnGitHub = () => !draft.key.startsWith(NEW);

  // Pictures

  const previews = new Map<string, string>();
  signal.addEventListener("abort", () => previews.forEach((url) => URL.revokeObjectURL(url)));
  const preview = (name: string) => {
    if (draft.images[name] && !previews.has(name)) previews.set(name, URL.createObjectURL(draft.images[name]));
    return previews.get(name) ?? rawAsset(draft.base.branch ?? github?.commit ?? config.repo.branch, name);
  };
  const findImage = (url: string) => {
    const name = assetName(url);
    return name ? preview(name) : /^https?:\/\//.test(url) ? url : null;
  };
  const namesInBody = () =>
    [...draft.body.matchAll(/\.\.\/\.\.\/assets\/([^\s)"']+)/g)].map((match) => assetName(match[0]) ?? "");

  async function addImage(file: File, isCover: boolean): Promise<string> {
    const { blob, extension } = await shrink(file);
    const title = draft.fields.slug || slugify(draft.fields.title);
    const own = slugify(file.name.replace(/\.[^.]*$/, "")) || "image";
    const name = freeName(
      isCover ? title || own : [title, own].filter(Boolean).join("-"),
      extension,
      [...(github?.assets ?? []), ...Object.keys(draft.images), ...namesInBody(), draft.fields.image],
    );
    draft.images[name] = blob;
    return name;
  }

  async function withImages(files: File[], isCover: boolean, use: (name: string) => void) {
    status.textContent = "Preparing the image…";
    try {
      for (const file of files) use(await addImage(file, isCover));
      changed();
    } catch (error) {
      status.textContent = messageOf(error);
    }
  }

  function showCover() {
    const { image } = draft.fields;
    const picture = find<HTMLImageElement>("[data-cover] img");
    picture.hidden = !image;
    if (image) picture.src = preview(image);
    find("[data-cover] span").textContent = image ? "Change" : "Add a cover image";
    find("[data-cover]").classList.toggle("is-empty", !image);
  }

  // Keeping what is typed

  let timer = 0;
  function changed() {
    onDevice = true;
    clearTimeout(timer);
    timer = window.setTimeout(keep, AUTOSAVE);
  }

  async function keep() {
    clearTimeout(timer);
    timer = 0;
    if (!onDevice) return;
    draft.savedAt = Date.now();
    try {
      await saveDraft(draft);
      if (!busy) status.textContent = "Saved on this device";
    } catch (error) {
      status.textContent = `Not saved on this device: ${messageOf(error)}`;
    }
    update();
  }
  const keepNow = () => void (timer && keep());
  document.addEventListener("visibilitychange", keepNow, { signal });
  window.addEventListener("pagehide", keepNow, { signal });
  signal.addEventListener("abort", keepNow);

  function update() {
    for (const button of [saveButton, publishButton, discardButton, deleteButton]) button.disabled = busy;
    // With a pull request open, saving is publishing.
    saveButton.hidden = Boolean(remote?.branch?.pullRequest);
    discardButton.hidden = !onDevice;
    deleteButton.hidden = !remote?.branch;
    slugInput.disabled = isPublished();
  }

  // The form

  const names = ["title", "intro", "tag", "pubDate", "slug"] as const;
  const input = (name: (typeof names)[number]) =>
    form.elements.namedItem(name) as HTMLInputElement | HTMLTextAreaElement;
  for (const name of names) input(name).value = draft.fields[name];
  form.addEventListener(
    "input",
    (event) => {
      const { name, value } = event.target as HTMLInputElement;
      if (!names.includes(name as keyof Fields & (typeof names)[number])) return;
      // These two grow with their text, and a title can't have line breaks.
      draft.fields[name as (typeof names)[number]] = value.replace(/\s*\n\s*/g, " ");
      if (name === "slug") chosenSlug = Boolean(value);
      if (name === "title" && !chosenSlug && !isPublished()) {
        draft.fields.slug = slugInput.value = slugify(value);
      }
      changed();
    },
    { signal },
  );
  form.addEventListener("submit", (event) => event.preventDefault(), { signal });
  for (const name of ["title", "intro"] as const) {
    input(name).addEventListener(
      "keydown",
      (event) => (event as KeyboardEvent).key === "Enter" && event.preventDefault(),
      { signal },
    );
  }
  find("[data-tags]").replaceChildren(
    ...[...new Set(github?.posts.map((post) => readPost(post.source).fields.tag))].sort().map((tag) => {
      const option = document.createElement("option");
      option.value = tag;
      return option;
    }),
  );

  const coverInput = find<HTMLInputElement>("[data-cover] input");
  const imageInput = find<HTMLInputElement>("[data-image-input]");
  for (const picker of [coverInput, imageInput]) {
    picker.accept = ACCEPT;
    picker.addEventListener(
      "change",
      () => {
        const files = [...(picker.files ?? [])];
        picker.value = "";
        if (!files.length) return;
        if (picker === imageInput) return void insertImages(files);
        void withImages(files, true, (name) => {
          draft.fields.image = name;
          showCover();
        });
      },
      { signal },
    );
  }

  // The text

  const insertImages = (files: File[]) =>
    withImages(files, false, (name) => editor.insertImage(assetUrl(name)));

  const coarse = matchMedia("(pointer: coarse)");
  const keyboard = () => {
    const seen = window.visualViewport;
    return seen ? Math.max(0, window.innerHeight - seen.height - seen.offsetTop) : 0;
  };
  show("edit");
  const editor: Editor = createEditor({
    parent: find("[data-editor]"),
    text: draft.body,
    findImage,
    onChange(text) {
      draft.body = text;
      changed();
    },
    onImages: insertImages,
    covered: () => {
      const gap = 16;
      return coarse.matches
        ? { top: bar.offsetHeight + gap, bottom: tools.offsetHeight + gap }
        : { top: bar.offsetHeight + tools.offsetHeight + gap, bottom: gap };
    },
  });
  signal.addEventListener("abort", () => editor.destroy());

  // Touch screens have the buttons at the bottom, where the keyboard would cover them.
  const placeTools = () =>
    tools.style.setProperty("--keyboard", `${coarse.matches ? keyboard() : 0}px`);
  window.visualViewport?.addEventListener("resize", placeTools, { signal });
  window.visualViewport?.addEventListener("scroll", placeTools, { signal });
  placeTools();
  // Pressing a button must not take the caret, and with it the keyboard, away from the text.
  tools.addEventListener("mousedown", (event) => event.preventDefault(), { signal });
  tools.addEventListener(
    "click",
    (event) => {
      const button = (event.target as Element).closest<HTMLButtonElement>("button");
      if (!button) return;
      if (button.dataset.command === "image") imageInput.click();
      else editor.run(button.dataset.command as CommandName);
    },
    { signal },
  );

  // Questions

  const dialog = find<HTMLDialogElement>("dialog");
  signal.addEventListener("abort", () => dialog.close());
  function ask(title: string, text: string, action: string): Promise<boolean> {
    dialog.querySelector("h2")!.textContent = title;
    dialog.querySelector("p")!.textContent = text;
    const yes = dialog.querySelector<HTMLButtonElement>("[value='yes']")!;
    yes.textContent = action;
    yes.hidden = !action;
    dialog.querySelector("[value='no']")!.textContent = action ? "Cancel" : "OK";
    dialog.returnValue = "";
    dialog.showModal();
    return new Promise((resolve) =>
      dialog.addEventListener("close", () => resolve(dialog.returnValue === "yes"), { once: true }),
    );
  }

  // GitHub

  async function work(text: string, task: () => Promise<void>) {
    if (busy) return;
    busy = true;
    status.textContent = text;
    update();
    try {
      await keep();
      await task();
    } catch (error) {
      if (error instanceof SignedOut) {
        signOut();
        return askToSignIn(`${error.message} Your text is safe on this device.`);
      }
      status.textContent = `${messageOf(error)} ${onDevice ? "Your text is safe on this device." : ""}`;
    } finally {
      busy = false;
      update();
    }
  }

  /** What to send, and null if something has to be fixed first. */
  async function prepare(forPublishing: boolean) {
    const fields = { ...draft.fields, pubDate: draft.fields.pubDate || day() };
    const needs = forPublishing ? missing(fields, draft.body) : fields.slug ? [] : ["a title"];
    if (needs.length) {
      await ask(`This post still needs ${needs.length > 1 ? "a few things" : needs[0]}`, needs.length > 1 ? `Add ${needs.join(", ")}.` : "", "");
      return null;
    }
    github ??= await getOverview();
    const file = isOnGitHub() ? draft.key : `${fields.slug}.md`;
    const twin = github.posts.find(
      (post) => post.file !== draft.key && (post.file === file || readPost(post.source).fields.slug === fields.slug),
    );
    if (twin) {
      await ask("That address is taken", `Another post is at /posts/${fields.slug}. Change the address of this one.`, "");
      return null;
    }
    if (forPublishing && file.endsWith(".mdx")) {
      const { checkMdx } = await import("./check-mdx");
      const problem = checkMdx(draft.body);
      if (problem) {
        await ask("This post wouldn't build", `${problem.line ? `Line ${problem.line}: ` : ""}${problem.message}`, "");
        if (problem.line) editor.goToLine(problem.line);
        return null;
      }
    }
    const used = new Set([fields.image, ...namesInBody()]);
    return {
      file,
      title: fields.title.trim() || fields.slug,
      source: writePost(fields, draft.body, draft.base.source),
      images: Object.fromEntries(Object.entries(draft.images).filter(([name]) => used.has(name))),
      published: draft.base.published,
      branch: draft.base.branch,
      body: draft.body,
      fields: JSON.stringify(draft.fields),
    };
  }
  type Prepared = NonNullable<Awaited<ReturnType<typeof prepare>>>;

  /** Saves to GitHub, and returns whether it did. */
  async function send(change: Prepared): Promise<boolean> {
    let commit: string;
    try {
      commit = await save(change);
    } catch (error) {
      if (!(error instanceof Changed)) throw error;
      const mine = await ask(error.message, "Your version would replace the one that is there now.", "Use mine");
      if (!mine) {
        status.textContent = "Saved on this device only";
        return false;
      }
      Object.assign(change, { published: undefined, branch: undefined }, error.now);
      draft.base.published = error.now.published;
      commit = await save(change);
    }
    const oldKey = draft.key;
    draft.key = change.file;
    draft.base = { source: change.source, published: change.published, branch: commit };
    for (const name of Object.keys(change.images)) {
      preview(name);
      delete draft.images[name];
    }
    // Typing goes on while this is under way, and that isn't on GitHub yet.
    onDevice = draft.body !== change.body || JSON.stringify(draft.fields) !== change.fields;
    clearTimeout(timer);
    timer = 0;
    if (onDevice) await saveDraft(draft);
    if (!onDevice || oldKey !== draft.key) await deleteDraft(oldKey);
    if (oldKey !== draft.key) history.replaceState(history.state, "", pageOf(draft.key));
    await refresh();
    return true;
  }

  async function refresh() {
    github = await getOverview();
    remote = github.posts.find((post) => post.file === draft.key);
  }

  saveButton.addEventListener(
    "click",
    () =>
      work("Saving to GitHub…", async () => {
        const change = await prepare(false);
        if (!change) return void (status.textContent = "Saved on this device");
        const agreed =
          remote?.branch ||
          (await ask(
            "Save this draft to GitHub?",
            "You can then carry on from another device. The repository is public, so anyone who looks there can read it.",
            "Save",
          ));
        if (!agreed) return void (status.textContent = "Saved on this device");
        status.textContent = "Saving to GitHub…";
        if (await send(change)) status.textContent = "Saved to GitHub";
      }),
    { signal },
  );

  publishButton.addEventListener(
    "click",
    () =>
      work("Checking…", async () => {
        const change = await prepare(true);
        const agreed =
          change &&
          (await ask(
            isPublished() ? "Publish these changes?" : `Publish “${change.title}”?`,
            "It goes live in about two minutes, after GitHub has checked that the site still builds.",
            "Publish",
          ));
        if (!agreed) return void (status.textContent = onDevice ? "Saved on this device" : "");
        status.textContent = "Sending to GitHub…";
        if (!(await send(change))) return;
        const pullRequest = await publish(change);
        await refresh();
        void follow(pullRequest);
      }),
    { signal },
  );

  discardButton.addEventListener(
    "click",
    async () => {
      const text = remote ? "The version on GitHub stays as it is." : "This post is only on this device, so it will be gone.";
      if (!(await ask("Discard what you changed on this device?", text, "Discard"))) return;
      onDevice = false;
      clearTimeout(timer);
      timer = 0;
      await deleteDraft(draft.key);
      await navigate(remote ? pageOf(draft.key) : "/write/", { history: "replace" });
    },
    { signal },
  );

  deleteButton.addEventListener(
    "click",
    async () => {
      const text = isPublished() ? "The published post stays as it is." : "This post was never published, so it will be gone.";
      if (!(await ask("Delete what is saved on GitHub?", text, "Delete"))) return;
      await work("Deleting…", async () => {
        await deleteBranch(remote!.branch!.refId);
        onDevice = false;
        await deleteDraft(draft.key);
        await navigate("/write/", { history: "replace" });
      });
    },
    { signal },
  );

  // Publishing

  let following = 0;
  async function follow(pullRequest: PullRequest) {
    const turn = ++following;
    const banner = find("[data-progress]");
    const report = (text: string, link?: { href: string; text: string }) => {
      banner.hidden = false;
      const parts: (string | Node)[] = [text];
      if (link) {
        const anchor = document.createElement("a");
        anchor.href = link.href;
        anchor.textContent = link.text;
        parts.push(" ", anchor);
      }
      banner.replaceChildren(...parts);
    };
    const onGitHub = { href: pullRequest.url, text: "See it on GitHub" };
    status.textContent = "";
    report(
      `GitHub is checking that the site builds, then publishes this. ${pullRequest.automatic ? "You can leave this page." : "Keep this page open until then."}`,
      onGitHub,
    );
    while (!signal.aborted && turn === following) {
      const progress = await getProgress(pullRequest).catch((error) => {
        console.warn("progress", error);
        return "checking" as const;
      });
      if (signal.aborted || turn !== following) return;
      if (progress === "merged") {
        report("Published. It is on the site in about a minute.", {
          href: `/posts/${draft.fields.slug}/`,
          text: "Open the post",
        });
        // The next change starts from what is published now.
        await refresh().catch(() => {});
        if (remote && !busy) {
          draft.base = { source: remote.source, published: remote.published, branch: remote.branch?.commit };
          if (!draft.fields.pubDate) {
            draft.fields.pubDate = input("pubDate").value = readPost(remote.source).fields.pubDate;
          }
          if (onDevice) await saveDraft(draft);
        }
        return update();
      }
      if (progress === "failed") {
        return report("The site doesn't build with this post, so it isn't published. Fix it here and publish again.", {
          href: `${pullRequest.url}/checks`,
          text: "See what went wrong",
        });
      }
      if (progress === "conflict") {
        return report("The published post changed in the meantime, and GitHub can't combine the two.", onGitHub);
      }
      if (progress === "closed") return report("This was closed on GitHub without being published.", onGitHub);
      await new Promise((resolve) => setTimeout(resolve, POLL));
    }
  }

  showCover();
  update();
  say(overview instanceof Error ? `${overview.message} You can go on writing and send it later.` : "");
  status.textContent = kept ? "Going on from what is on this device" : "";
  const file = find<HTMLAnchorElement>("[data-file]");
  file.hidden = !remote;
  if (remote) file.href = `${site}/blob/${remote.branch ? `write/${remote.file}` : config.repo.branch}/${POSTS}/${remote.file}`;
  if (remote?.branch?.pullRequest) void follow(remote.branch.pullRequest);
  if (!kept && !remote) input("title").focus();
}
