/**
 * Comments in the gallery: on an album, under its photos, and on each photo, in a panel in the
 * viewer. A page is known to the comments Worker by its share link on photos.byk.im, which stays
 * the same however /photos works. Both kinds of comment belong to the album's standard.site
 * record; those on a photo also say which one. Nothing appears unless that Worker's script has loaded.
 */
import { albumUri } from "../lib/atproto-records.mjs";

const OPEN_KEY = "photos:comments";

export interface PhotoComments {
  /** The viewer moved to this photo. */
  show(id: string): void;
}

interface Change {
  subject: string;
  count: number;
}

export function setUpComments(
  root: HTMLElement,
  album: string,
  showWholeAlbum: () => void,
): PhotoComments {
  const dialog = root.querySelector<HTMLDialogElement>("dialog")!;
  const toggle = dialog.querySelector<HTMLButtonElement>("[data-comments-toggle]")!;
  const badge = toggle.querySelector<HTMLElement>("[data-count]")!;
  const panel = dialog.querySelector<HTMLElement>("[data-comments]")!;
  const section = root.querySelector<HTMLElement>("[data-album-comments]")!;
  const jump = root.querySelector<HTMLButtonElement>("[data-show-comments]")!;
  const thread = albumUri(album.split("/").pop()!);
  for (const element of root.querySelectorAll("site-comments")) element.setAttribute("thread", thread);
  let counts: Record<string, number> = {};
  let photo = "";
  let ready = false;
  // Stays open from photo to photo, and through signing in, which leaves the page.
  let open = sessionStorage.getItem(OPEN_KEY) === "1";

  function update() {
    if (!ready) return;
    toggle.hidden = false;
    const count = counts[photo] ?? 0;
    badge.textContent = count ? String(count) : "";
    toggle.setAttribute("aria-label", count ? `Comments (${count})` : "Comments");
    toggle.setAttribute("aria-expanded", String(open));
    panel.hidden = !open;
    dialog.classList.toggle("with-comments", open);
    // Only asks for comments that somebody is going to see.
    if (open && photo) panel.querySelector("site-comments")!.setAttribute("subject", photo);
  }

  function setOpen(value: boolean) {
    open = value;
    sessionStorage.setItem(OPEN_KEY, value ? "1" : "");
    update();
  }

  toggle.addEventListener("click", () => setOpen(!open));
  // Escape closes the panel first, so that it can't throw away what somebody is writing.
  dialog.addEventListener("cancel", (event) => {
    if (!open || panel.hidden) return;
    event.preventDefault();
    setOpen(false);
    toggle.focus();
  });

  root.addEventListener("commentschange", (event) => {
    const { subject, count } = (event as CustomEvent<Change>).detail;
    if (subject === album) jump.textContent = count ? `Comments (${count})` : "Comments";
    else counts[subject] = count;
    update();
  });
  jump.addEventListener("click", () => {
    showWholeAlbum();
    section.scrollIntoView();
  });

  customElements.whenDefined("site-comments").then(async () => {
    if (!root.isConnected) return;
    ready = true;
    update();
    section.hidden = jump.hidden = false;
    // Coming back from signing in. Add every photo first, or they would push the comments away.
    if (location.hash === "#comments") showWholeAlbum();
    section.querySelector("site-comments")!.setAttribute("subject", album);
    const response = await fetch(
      `${root.dataset.commentsOrigin}/counts?${new URLSearchParams({ under: `${album}/` })}`,
    );
    if (!response.ok) return;
    counts = { ...(await response.json()), ...counts };
    update();
  }).catch((error) => console.error(error));

  return {
    show(id) {
      photo = `${album}/${id}`;
      update();
    },
  };
}
