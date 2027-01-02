/** Makes pictures from a camera or a screenshot small enough to keep in the repository. */

// The widest the site shows is 750 CSS pixels for covers and about 900 in posts.
const MAX_WIDTH = 2000;
const QUALITY = 0.85;
// Drawing these would lose their movement or their sharpness.
const KEEP = ["image/gif", "image/svg+xml"];
const MAX_KEPT = 5 * 1024 * 1024;

export const ACCEPT = "image/jpeg,image/png,image/webp,image/avif,image/gif,image/svg+xml";

export async function shrink(file: Blob): Promise<{ blob: Blob; extension: string }> {
  if (KEEP.includes(file.type)) {
    if (file.size > MAX_KEPT) throw new Error("That file is over 5 MB. A video or a smaller one would be better.");
    return { blob: file, extension: file.type === "image/gif" ? "gif" : "svg" };
  }
  // Also leaves out what the camera wrote into the file, such as where the picture was taken.
  const picture = await createImageBitmap(file).catch(() => {
    throw new Error("This browser can't open that image. Try a JPEG, PNG or WebP.");
  });
  const scale = Math.min(1, MAX_WIDTH / picture.width);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(picture.width * scale);
  canvas.height = Math.round(picture.height * scale);
  const context = canvas.getContext("2d")!;
  context.imageSmoothingQuality = "high";
  context.drawImage(picture, 0, 0, canvas.width, canvas.height);
  picture.close();

  const encode = (type: string) =>
    new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, QUALITY));
  let blob = await encode("image/webp");
  // Safari can't write WebP and hands back a PNG, which is big for a photo.
  if (blob?.type === "image/png" && file.type !== "image/png") blob = await encode("image/jpeg");
  if (!blob) throw new Error("That image is too big for this browser.");
  return { blob, extension: { "image/webp": "webp", "image/jpeg": "jpg" }[blob.type] ?? "png" };
}
