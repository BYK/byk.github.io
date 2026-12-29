/**
 * Fills /photos from the Worker in workers/photos: every album, or one with ?album=<name>.
 * Because the list comes from there, new albums show up without building the blog again.
 */
interface Photo {
  id: string;
  width: number;
  height: number;
  taken: number | null;
}

interface AlbumSummary {
  slug: string;
  title: string;
  count: number;
  from: number | null;
  to: number | null;
  cover: Photo;
}

const day = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});
const month = new Intl.DateTimeFormat("en-GB", {
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});

export async function showPhotos(root: HTMLElement) {
  const origin = root.dataset.origin!;
  const slug = new URLSearchParams(location.search).get("album");
  const message = find(root, "[data-message]");
  message.textContent = "Loading…";
  try {
    if (slug) await showAlbum(root, origin, slug);
    else await showAlbums(root, origin);
    message.hidden = true;
  } catch (error) {
    console.error(error);
    if (slug) setHeading(root, "Photos");
    message.textContent =
      error instanceof Response && error.status === 404
        ? "That album doesn’t exist, or it has moved."
        : "The photos can’t be loaded right now. Please try again in a few minutes.";
    find(root, "[data-back]").hidden = !slug;
  }
}

async function load<T>(url: string): Promise<T> {
  const response = await fetch(url);
  if (!response.ok) throw response;
  return response.json();
}

async function showAlbums(root: HTMLElement, origin: string) {
  const { widths, albums } = await load<{ widths: number[]; albums: AlbumSummary[] }>(
    `${origin}/albums.json`,
  );
  if (!albums.length) throw new Error("No albums");
  const template = find<HTMLTemplateElement>(root, "[data-album-template]");
  const list = find(root, "[data-albums]");
  albums.forEach((album, index) => {
    const item = template.content.cloneNode(true) as DocumentFragment;
    find<HTMLAnchorElement>(item, "a").href = `/photos/?album=${album.slug}`;
    const image = find<HTMLImageElement>(item, "img");
    image.loading = index < 3 ? "eager" : "lazy";
    image.classList.add(index % 2 ? "rotate-1" : "-rotate-1");
    setImage(image, origin, album.slug, album.cover, widths, 960);
    find(item, "[data-title]").textContent = album.title;
    find(item, "[data-detail]").textContent = describe(album.count, album.from, album.to);
    list.append(item);
  });
}

async function showAlbum(root: HTMLElement, origin: string, slug: string) {
  const { title, widths, photos } = await load<{
    title: string;
    widths: number[];
    photos: Photo[];
  }>(`${origin}/albums/${encodeURIComponent(slug)}.json`);
  // The visitor may have moved on while this was loading.
  if (!root.isConnected) return;

  const times = photos.map((photo) => photo.taken).filter((time) => time !== null);
  setHeading(root, title);
  document.title = title;
  find(root, "[data-detail]").textContent = describe(
    photos.length,
    times.length ? Math.min(...times) : null,
    times.length ? Math.max(...times) : null,
  );
  find(root, "[data-back]").hidden = false;
  const share = find<HTMLButtonElement>(root, "[data-share-album]");
  share.hidden = false;
  share.addEventListener("click", () => shareLink(share, title, `${origin}/${slug}`));

  const links = photos.map((photo, index) => {
    const link = document.createElement("a");
    const taken = photo.taken === null ? "" : day.format(photo.taken);
    link.className = "photo";
    link.id = photo.id;
    link.href = imageUrl(origin, slug, photo, widths.at(-1)!);
    link.dataset.taken = taken;
    link.dataset.astroReload = "";
    link.style.setProperty("--ratio", (photo.width / photo.height).toFixed(4));
    const image = document.createElement("img");
    image.loading = index < 4 ? "eager" : "lazy";
    image.decoding = "async";
    image.sizes = "(min-width: 768px) 420px, 60vw";
    image.alt = [`Photo ${index + 1} of ${photos.length}`, taken].filter(Boolean).join(", ");
    setImage(image, origin, slug, photo, widths, 480);
    link.append(image);
    return link;
  });
  find(root, "[data-photos]").append(...links);
  setUpViewer(
    find<HTMLDialogElement>(root, "dialog"),
    links,
    (link) => `${origin}/${slug}/${link.id}`,
    title,
  );
}

function setUpViewer(
  dialog: HTMLDialogElement,
  links: HTMLAnchorElement[],
  linkTo: (link: HTMLAnchorElement) => string,
  title: string,
) {
  const image = find<HTMLImageElement>(dialog, "img");
  const caption = find(dialog, "p");
  const previous = find<HTMLButtonElement>(dialog, "[data-prev]");
  const next = find<HTMLButtonElement>(dialog, "[data-next]");
  let current = -1;

  // replaceState keeps Back on the previous page instead of stepping through photos.
  const setHash = (hash: string) =>
    history.replaceState(history.state, "", location.pathname + location.search + (hash && `#${hash}`));

  const fill = (target: HTMLImageElement, link: HTMLAnchorElement) => {
    const thumbnail = find<HTMLImageElement>(link, "img");
    target.sizes = "100vw";
    target.srcset = thumbnail.srcset;
    target.src = link.href;
    target.alt = thumbnail.alt;
  };

  const describeCurrent = () =>
    [`${current + 1} of ${links.length}`, links[current].dataset.taken].filter(Boolean).join(" · ");

  function show(index: number) {
    if (index < 0 || index >= links.length) return;
    current = index;
    image.removeAttribute("srcset");
    fill(image, links[index]);
    caption.textContent = describeCurrent();
    previous.disabled = index === 0;
    next.disabled = index === links.length - 1;
    setHash(links[index].id);
    if (!dialog.open) {
      dialog.showModal();
      // Otherwise the first button starts out highlighted.
      dialog.focus();
      document.documentElement.classList.add("overflow-hidden");
    }
    if (links[index + 1]) fill(new Image(), links[index + 1]);
  }

  links.forEach((link, index) =>
    link.addEventListener("click", (event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey) return;
      event.preventDefault();
      show(index);
    }),
  );
  previous.addEventListener("click", () => show(current - 1));
  next.addEventListener("click", () => show(current + 1));
  find(dialog, "[data-share]").addEventListener("click", () =>
    shareLink(caption, title, linkTo(links[current]), describeCurrent),
  );
  find(dialog, "[data-close]").addEventListener("click", () => dialog.close());
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener("close", () => {
    document.documentElement.classList.remove("overflow-hidden");
    setHash("");
    links[current]?.focus({ preventScroll: true });
    links[current]?.scrollIntoView({ block: "nearest" });
  });
  dialog.addEventListener("keydown", (event) => {
    if (event.key === "ArrowLeft") show(current - 1);
    if (event.key === "ArrowRight") show(current + 1);
  });

  let start: PointerEvent | null = null;
  dialog.addEventListener("pointerdown", (event) => {
    start = event.isPrimary && event.pointerType !== "mouse" ? event : null;
  });
  dialog.addEventListener("pointercancel", () => (start = null));
  dialog.addEventListener("pointerup", (event) => {
    if (!start) return;
    const across = event.clientX - start.clientX;
    const down = event.clientY - start.clientY;
    start = null;
    const zoomed = (window.visualViewport?.scale ?? 1) > 1.05;
    if (zoomed || Math.abs(across) < 50 || Math.abs(across) < Math.abs(down) * 1.5) return;
    show(current + (across < 0 ? 1 : -1));
  });

  show(links.findIndex((link) => link.id === location.hash.slice(1)));
}

/** Shares the Worker's address, because that is the one with a proper preview. */
async function shareLink(status: HTMLElement, title: string, url: string, restore?: () => string) {
  if (navigator.share && matchMedia("(pointer: coarse)").matches) {
    await navigator.share({ title, url }).catch(() => {});
    return;
  }
  const before = status.textContent;
  status.textContent = await navigator.clipboard.writeText(url).then(
    () => "Link copied",
    () => url,
  );
  setTimeout(() => (status.textContent = restore ? restore() : before), 2000);
}

const imageUrl = (origin: string, slug: string, photo: Photo, width: number) =>
  `${origin}/${slug}/${photo.id}/${width}.webp`;

function setImage(
  image: HTMLImageElement,
  origin: string,
  slug: string,
  photo: Photo,
  widths: number[],
  fallback: number,
) {
  image.width = photo.width;
  image.height = photo.height;
  // Google never enlarges a photo, so sizes beyond the original would only repeat it.
  image.srcset = widths
    .filter((_, i) => i === 0 || widths[i - 1] < photo.width)
    .map((width) => `${imageUrl(origin, slug, photo, width)} ${Math.min(width, photo.width)}w`)
    .join(", ");
  image.src = imageUrl(origin, slug, photo, fallback);
}

function setHeading(root: HTMLElement, text: string) {
  const heading = find(root, "[data-heading]");
  heading.textContent = text;
  heading.style.visibility = "";
}

function describe(count: number, from: number | null, to: number | null): string {
  const photos = count === 1 ? "1 photo" : `${count} photos`;
  if (from === null || to === null) return photos;
  const [first, last] = [month.format(from), month.format(to)];
  return `${photos} · ${first === last ? first : `${first} – ${last}`}`;
}

function find<T extends HTMLElement = HTMLElement>(parent: ParentNode, selector: string): T {
  const element = parent.querySelector<T>(selector);
  if (!element) throw new Error(`Missing ${selector}`);
  return element;
}
