/**
 * Shows one photo at a time and moves gently between them: the next photo fades in on top of the
 * last one while the frame they share changes from one's shape to the other's.
 */
export interface Slide {
  full: HTMLImageElement;
  /** A small version to show until the full one has loaded. */
  thumbnail: string;
  ratio: number;
}

const FADE: KeyframeAnimationOptions = { duration: 300, easing: "ease-out" };
const MOVE: KeyframeAnimationOptions = { duration: 350, easing: "cubic-bezier(0.2, 0, 0, 1)" };

export function setUpStage(stage: HTMLElement) {
  let latest = 0;
  const moves = new WeakMap<Element, Animation>();
  const slides = () => [...stage.children] as HTMLElement[];
  const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

  /** Where a photo of this shape sits when nothing is moving. */
  function resting(ratio: number): DOMRect {
    const { x, y, width, height } = stage.getBoundingClientRect();
    const fitted = Math.min(width, height * ratio);
    return new DOMRect(
      x + (width - fitted) / 2,
      y + (height - fitted / ratio) / 2,
      fitted,
      fitted / ratio,
    );
  }

  /** What a slide covers right now, also halfway through a move. */
  function covered(slide: HTMLElement): DOMRect {
    return moves.get(slide)?.playState === "running"
      ? slide.getBoundingClientRect()
      : resting(Number(slide.dataset.ratio));
  }

  function move(slide: HTMLElement, from: DOMRect, to: DOMRect) {
    const origin = stage.getBoundingClientRect();
    // Both photos fill the frame while it moves, so neither is ever squashed.
    const frame = (rect: DOMRect): Keyframe => ({
      left: `${rect.x - origin.x}px`,
      top: `${rect.y - origin.y}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
      objectFit: "cover",
      backgroundSize: "cover",
    });
    moves.get(slide)?.cancel();
    moves.set(slide, slide.animate([frame(from), frame(to)], MOVE));
  }

  return {
    /** Forgets the last photo, so the next one doesn't come out of it. */
    clear() {
      latest++;
      stage.replaceChildren();
    },

    /** Starts from the given place on the screen if there is no photo to replace. */
    async show({ full, thumbnail, ratio }: Slide, opener?: DOMRect) {
      const turn = ++latest;
      const small = new Image();
      small.src = thumbnail;
      const loaded = full.decode();
      // Until there is something to fade to, the last photo stays.
      await Promise.any([small.decode(), loaded]).catch(() => {});
      if (turn !== latest) return;

      const slide = document.createElement("div");
      slide.dataset.ratio = String(ratio);
      slide.style.backgroundImage = `url("${thumbnail}")`;
      slide.append(full);
      full.style.opacity = "0";
      const reveal = () => {
        full.style.opacity = "";
        full.animate({ opacity: [0, 1] }, FADE).finished.then(
          () => (slide.style.backgroundImage = ""),
          () => {},
        );
      };
      // If it can't be decoded, let the browser show what it has, or the description.
      loaded.then(reveal, reveal);

      const before = slides();
      const last = before.at(-1);
      const from = last ? covered(last) : opener;
      stage.append(slide);
      if (reducedMotion()) {
        for (const old of before) old.animate({ opacity: 0 }, { ...FADE, fill: "forwards" });
      } else if (from) {
        const to = resting(ratio);
        for (const each of slides()) move(each, from, to);
      }
      // The old photo stays solid underneath, or the background would shine through halfway.
      await slide.animate({ opacity: [0, 1] }, FADE).finished.catch(() => {});
      while (slide.isConnected && slide.previousSibling) slide.previousSibling.remove();
    },

    /** Moves the photo to its place on the page, while the viewer around it fades out. */
    leaveTo(target: DOMRect) {
      latest++;
      const last = slides().at(-1);
      if (!last || reducedMotion()) return;
      const from = covered(last);
      for (const each of slides()) move(each, from, target);
    },
  };
}
