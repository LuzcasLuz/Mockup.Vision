import type { Perception } from '../../types/mockup';
import { blobToImageBitmap, blobToRgba, loadImageDimensions, resizeBlobToMatch } from '../imageUtils';
import { decodeRegions } from './segmentation';

type Coverage = {
  width: number;
  height: number;
  alpha: Uint8Array;
  labels: Uint8Array;
  blocked: Uint8Array;
};

async function paint(ctx: OffscreenCanvasRenderingContext2D, blob: Blob) {
  const bitmap = await blobToImageBitmap(blob);
  try {
    ctx.drawImage(bitmap, 0, 0, ctx.canvas.width, ctx.canvas.height);
  } finally {
    bitmap.close();
  }
}

/** Keep the downloadable RGBA layer in the same pixel grid as its mask,
 * using the editor's photo for color instead of a second product rendering. */
export async function cutoutPhoto(photo: Blob, mask: Blob) {
  const matte = await blobToImageBitmap(mask);
  const canvas = new OffscreenCanvas(matte.width, matte.height);
  const ctx = canvas.getContext('2d');
  try {
    if (!ctx) throw new Error('Could not prepare the product cutout.');
    ctx.drawImage(matte, 0, 0);
  } finally {
    matte.close();
  }
  ctx.globalCompositeOperation = 'source-atop';
  ctx.imageSmoothingQuality = 'high';
  await paint(ctx, photo);
  return canvas.convertToBlob({ type: 'image/png' });
}

/** Clean the substrate independently of artwork UVs, transparency and the editable mask offset. */
export async function blankTemplate(photo: Blob, coverage: Coverage, plate?: Blob, objectMask?: Blob) {
  const { width, height, alpha, labels, blocked } = coverage;
  const { width: w, height: h } = await loadImageDimensions(photo);
  const matte = new OffscreenCanvas(width, height);
  const mask = matte.getContext('2d');
  if (!mask) throw new Error('Could not prepare the template mask.');
  const pixels = mask.createImageData(width, height);
  // Include the rest of the visible product only with a full photographic plate.
  // A flat fallback must never paint over non-printable parts of the product.
  const rgba = new Uint32Array(pixels.data.buffer);
  const object = plate && objectMask ? await resizeBlobToMatch(objectMask, width, height, false) : undefined;
  for (let i = 0; i < alpha.length; i++) {
    if (blocked[i] || !(alpha[i] || labels[i] || (object && object[4 * i + 3] >= 128))) continue;
    rgba[i] = 0xffffffff;
  }
  mask.putImageData(pixels, 0, 0);
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not prepare the blank template.');
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(matte, 0, 0, w, h);
  matte.width = 1;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  if (plate) {
    // The opaque white backing also seals any transparent pixels in a returned plate.
    ctx.globalCompositeOperation = 'source-atop';
    await paint(ctx, plate);
  }
  ctx.globalCompositeOperation = 'destination-over';
  await paint(ctx, photo);
  return canvas.convertToBlob({ type: 'image/png' });
}

/** Upgrade older AI scenes locally before displaying or exporting their master. */
export async function restoreBlankTemplate(
  photo: Blob, mask: Blob, perception?: Perception, objectMask?: Blob
) {
  if (!perception || perception.template || !perception.maps.regions) return photo;
  const { rgba, width, height } = await blobToRgba(mask);
  const ids = await resizeBlobToMatch(perception.maps.regions, width, height, false);
  const { labels, blocked } = decodeRegions(ids, perception.analysis.surfaceCount);
  const alpha = new Uint8Array(width * height);
  for (let i = 0; i < alpha.length; i++) alpha[i] = rgba[4 * i + 3];
  const plate = perception.errors.white ? undefined : perception.maps.white;
  const result = await blankTemplate(photo, { width, height, labels, blocked, alpha }, plate, objectMask);
  perception.template = plate ? 'white' : 'neutral';
  return result;
}
