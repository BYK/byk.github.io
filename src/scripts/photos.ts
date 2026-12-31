/**
 * Fills /photos from the Worker in workers/photos: every album, or one with ?album=<name>.
 * Because the list comes from there, new albums show up without building the blog again.
 */
import { count } from "./analytics";
import { setUpComments } from "./photo-comments";
import { setUpStage } from "./photo-stage";

interface Photo {
  id: string;
  width: number;
  height: number;
  taken: number | null;
}

/** Any of these can be missing: not every photo keeps its camera details. */
interface PhotoInfo {
  camera?: string;
  lens?: string;
  focalLength?: string;
  aperture?: string;
  exposure?: string;
  iso?: number;
}

interface AlbumSummary {
  slug: string;
  title: string;
  count: number;
  from: number | null;
  to: number | null;
  cover: Photo;
}

/** How many tiles to add at a time. The next batch goes in well before it scrolls into view. */
const ALBUMS_AT_ONCE = 24;
const PHOTOS_AT_ONCE = 60;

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
  // Read this first: the page is still short, so the browser is about to save a smaller number.
  const top: number = history.state?.scrollY ?? 0;
  const message = find(root, "[data-message]");
  message.textContent = "Loading…";
  try {
    if (slug) await showAlbum(root, origin, slug, top);
    else await showAlbums(root, origin, top);
    message.hidden = true;
  } catch (error) {
    if (!(error instanceof Response)) console.error(error);
    else if (error.status !== 404) console.error(`${error.url} answered ${error.status}`);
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

async function showAlbums(root: HTMLElement, origin: string, top: number) {
  const { widths, albums } = await load<{ widths: number[]; albums: AlbumSummary[] }>(
    `${origin}/albums.json`,
  );
  if (!albums.length) throw new Error("No albums");
  if (!root.isConnected) return;
  const template = find<HTMLTemplateElement>(root, "[data-album-template]");
  const grid = growAsYouScroll(find(root, "[data-albums]"), albums.length, ALBUMS_AT_ONCE, (index) => {
    const album = albums[index];
    const item = template.content.firstElementChild!.cloneNode(true) as HTMLElement;
    find<HTMLAnchorElement>(item, "a").href = `/photos/?album=${album.slug}`;
    const image = find<HTMLImageElement>(item, "img");
    image.loading = index < 3 ? "eager" : "lazy";
    image.classList.add(index % 2 ? "rotate-1" : "-rotate-1");
    setImage(image, origin, album.slug, album.cover, widths, 960);
    find(item, "[data-title]").textContent = album.title;
    find(item, "[data-detail]").textContent = describe(album.count, album.from, album.to);
    return item;
  });
  returnToScroll(grid, top);
}

async function showAlbum(root: HTMLElement, origin: string, slug: string, top: number) {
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

  const describePhoto = (index: number) => {
    const { taken } = photos[index];
    return { place: `${index + 1} of ${photos.length}`, taken: taken === null ? "" : day.format(taken) };
  };

  const list = find(root, "[data-photos]");
  const grid = growAsYouScroll(list, photos.length, PHOTOS_AT_ONCE, (index) => {
    const photo = photos[index];
    const link = document.createElement("a");
    link.className = "photo";
    link.href = imageUrl(origin, slug, photo, widths.at(-1)!);
    link.dataset.astroReload = "";
    link.style.setProperty("--ratio", (photo.width / photo.height).toFixed(4));
    const image = document.createElement("img");
    image.loading = index < 4 ? "eager" : "lazy";
    image.decoding = "async";
    image.sizes = "(min-width: 768px) 420px, 60vw";
    const { place, taken } = describePhoto(index);
    image.alt = [`Photo ${place}`, taken].filter(Boolean).join(", ");
    setImage(image, origin, slug, photo, widths, 480);
    link.append(image);
    link.addEventListener("click", (event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey) return;
      event.preventDefault();
      show(index);
    });
    return link;
  });

  const comments = setUpComments(root, `${origin}/${slug}`, () => grid.growTo(photos.length));

  const show = setUpViewer(find<HTMLDialogElement>(root, "dialog"), {
    count: photos.length,
    id: (index) => photos[index].id,
    fill(image, index) {
      // Tall photos are limited by the stage's height, which photos.css sets.
      const { width, height } = photos[index];
      image.sizes = `min(100vw, (100vh - 140px) * ${(width / height).toFixed(3)})`;
      setImage(image, origin, slug, photos[index], widths, widths.at(-1)!);
      image.alt = `Photo ${describePhoto(index).place}`;
    },
    ratio: (index) => photos[index].width / photos[index].height,
    tile: (index) => list.children[index]?.getBoundingClientRect(),
    thumbnail: (index) =>
      list.children[index]?.querySelector("img")?.currentSrc ||
      imageUrl(origin, slug, photos[index], widths[0]),
    caption: (index) => Object.values(describePhoto(index)).filter(Boolean).join(" · "),
    async details(index) {
      const info = await load<PhotoInfo>(`${origin}/${slug}/${photos[index].id}/info.json`);
      const iso = info.iso && `ISO ${info.iso}`;
      return [info.camera, info.lens, info.focalLength, info.aperture, info.exposure, iso]
        .filter(Boolean)
        .join(" · ");
    },
    share: (status, index, restore) =>
      shareLink(status, title, `${origin}/${slug}/${photos[index].id}`, restore),
    shown(index) {
      comments.show(photos[index].id);
      count("photo_view", { photo: photos[index].id });
    },
    closed(index) {
      // The viewer may have moved past what has been added to the page so far.
      grid.growTo(index + 1);
      const link = list.children[index] as HTMLElement;
      link.focus({ preventScroll: true });
      link.scrollIntoView({ block: "nearest", behavior: "instant" });
    },
  });

  const linked = photos.findIndex((photo) => photo.id === location.hash.slice(1));
  if (linked === -1) returnToScroll(grid, top);
  else show(linked);
}

interface Grid {
  growTo(count: number): void;
  complete(): boolean;
}

/** Adds items in batches as the end of the list gets close, so a long list stays quick. */
function growAsYouScroll(
  list: HTMLElement,
  total: number,
  batch: number,
  create: (index: number) => HTMLElement,
): Grid {
  let shown = 0;
  const end = document.createElement("div");
  list.after(end);
  const observer = new IntersectionObserver(
    (entries) => {
      if (entries.some((entry) => entry.isIntersecting)) growTo(shown + batch);
    },
    { rootMargin: "1500px" },
  );

  function growTo(count: number) {
    const target = Math.min(count, total);
    const added: HTMLElement[] = [];
    while (shown < target) added.push(create(shown++));
    list.append(...added);
    observer.disconnect();
    // Observing again reports whether the end is still close, for tall screens.
    if (shown < total) observer.observe(end);
    else end.remove();
  }

  growTo(batch);
  return { growTo, complete: () => shown >= total };
}

/** After Back or a reload, adds enough to get to where the visitor was. */
function returnToScroll(grid: Grid, top: number) {
  if (!top) return;
  let count = ALBUMS_AT_ONCE;
  while (!grid.complete() && document.documentElement.scrollHeight < top + innerHeight) {
    count += PHOTOS_AT_ONCE;
    grid.growTo(count);
  }
  scrollTo({ top, behavior: "instant" });
}

interface Slides {
  count: number;
  id(index: number): string;
  fill(image: HTMLImageElement, index: number): void;
  ratio(index: number): number;
  /** Where the photo is on the page, if it has been added yet. */
  tile(index: number): DOMRect | undefined;
  /** A small version, usually one the page has already loaded. */
  thumbnail(index: number): string;
  caption(index: number): string;
  /** Camera and settings, or nothing if the photo doesn't have them. */
  details(index: number): Promise<string>;
  share(status: HTMLElement, index: number, restore: () => string): void;
  shown(index: number): void;
  closed(index: number): void;
}

function setUpViewer(dialog: HTMLDialogElement, slides: Slides) {
  const stage = setUpStage(find(dialog, "[data-stage]"));
  const caption = find(dialog, "[data-caption]");
  const details = find(dialog, "[data-details]");
  const previous = find<HTMLButtonElement>(dialog, "[data-prev]");
  const next = find<HTMLButtonElement>(dialog, "[data-next]");
  let current = -1;

  // replaceState keeps Back on the previous page instead of stepping through photos.
  const setHash = (hash: string) =>
    history.replaceState(history.state, "", location.pathname + location.search + (hash && `#${hash}`));

  function show(index: number) {
    if (index < 0 || index >= slides.count) return;
    current = index;
    const opener = dialog.open ? undefined : slides.tile(index);
    if (!dialog.open) stage.clear();
    const full = new Image();
    slides.fill(full, index);
    stage.show({ full, thumbnail: slides.thumbnail(index), ratio: slides.ratio(index) }, opener);
    caption.textContent = slides.caption(index);
    showDetails(index);
    previous.disabled = index === 0;
    next.disabled = index === slides.count - 1;
    setHash(slides.id(index));
    slides.shown(index);
    if (!dialog.open) {
      dialog.showModal();
      // Otherwise the first button starts out highlighted.
      dialog.focus();
      document.documentElement.classList.add("overflow-hidden");
    }
    if (index + 1 < slides.count) slides.fill(new Image(), index + 1);
  }

  async function showDetails(index: number) {
    details.textContent = "";
    // Don't ask about photos that are only being flicked past.
    await new Promise((resolve) => setTimeout(resolve, 250));
    if (index !== current || !dialog.open) return;
    // They're an extra, so a photo without them simply shows none.
    const text = await slides.details(index).catch(() => "");
    if (index === current) details.textContent = text;
  }

  previous.addEventListener("click", () => show(current - 1));
  next.addEventListener("click", () => show(current + 1));
  find(dialog, "[data-share]").addEventListener("click", () =>
    slides.share(caption, current, () => slides.caption(current)),
  );
  find(dialog, "[data-close]").addEventListener("click", () => dialog.close());
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener("close", () => {
    document.documentElement.classList.remove("overflow-hidden");
    setHash("");
    slides.closed(current);
    const tile = slides.tile(current);
    if (tile) stage.leaveTo(tile);
  });
  // Arrow keys and swipes in the comments belong to whoever is writing or scrolling there.
  const inComments = (event: Event) => (event.target as Element).closest("[data-comments]") !== null;
  dialog.addEventListener("keydown", (event) => {
    if (inComments(event)) return;
    if (event.key === "ArrowLeft") show(current - 1);
    if (event.key === "ArrowRight") show(current + 1);
  });

  let start: PointerEvent | null = null;
  dialog.addEventListener("pointerdown", (event) => {
    start = event.isPrimary && event.pointerType !== "mouse" && !inComments(event) ? event : null;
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

  return show;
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
