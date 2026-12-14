import { encodeBitmap } from './imageUtils';
import type { ImageJob, PreparedImage } from './projectImages';

// Canvas quality 1 is only a hint. Accept lossless WebP only when the
// actual image chunk is VP8L. Skip the colour profile written by Chromium.
async function webpChunk(blob: Blob) {
  if (blob.type !== 'image/webp') return;
  const bytes = new Uint8Array(await blob.slice(0, 4096).arrayBuffer());
  const tag = (offset: number) => String.fromCharCode(...bytes.subarray(offset, offset + 4));
  const view = new DataView(bytes.buffer);
  if (tag(0) !== 'RIFF' || tag(8) !== 'WEBP' || view.getUint32(4, true) + 8 !== blob.size) return;
  for (let i = 12; i + 8 <= bytes.length;) {
    const type = tag(i);
    const size = view.getUint32(i + 4, true);
    const end = i + 8 + size + (size & 1);
    if (type === 'VP8 ' || type === 'VP8L') return { type, offset: i, end };
    // A separate ALPH payload cannot be dropped when rewrapping a VP8 image.
    if (type !== 'VP8X' && type !== 'ICCP') return;
    i = end;
  }
}

// Save the browser's sRGB output as a simple image. Reuse only that form on
// subsequent saves. Other inputs (profiles, EXIF, trailers) go through the decoder.
async function savedPhoto(blob: Blob, fromCanvas = false) {
  const chunk = await webpChunk(blob);
  if (!chunk || chunk.end !== blob.size) return;
  if (chunk.offset === 12) return blob;
  if (!fromCanvas) return;
  const header = new Uint8Array([82, 73, 70, 70, 0, 0, 0, 0, 87, 69, 66, 80]);
  new DataView(header.buffer).setUint32(4, blob.size - chunk.offset + 4, true);
  return new Blob([header, blob.slice(chunk.offset)], { type: 'image/webp' });
}

async function prepare({ source, kind }: ImageJob): Promise<PreparedImage> {
  const bitmap = await createImageBitmap(source);
  let canvas: OffscreenCanvas | undefined;
  try {
    const small = source.size < 128 * 1024;
    const exact = kind === 'artwork' || kind === 'data' || small || source.type === 'image/webp';
    const quality = exact ? 1 : kind === 'master' ? .92 : .96;
    const previews = kind === 'master' ? {
      thumbnail: await encodeBitmap(bitmap, 384, { type: 'image/webp', quality: .88 }),
      preview: await encodeBitmap(bitmap, 512, { type: 'image/png' }, 16),
    } : {};
    if (kind === 'master' && source.type === 'image/webp') {
      const original = await savedPhoto(source);
      if (original) return { blob: original, ...previews };
    }
    // Keep the editor's GPU surfaces free and release the decoded source
    // before allocating encoder buffers for a full-resolution photo.
    canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('No 2D canvas for background encoding.');
    context.drawImage(bitmap, 0, 0);
    bitmap.close();
    const result = await canvas.convertToBlob({ type: 'image/webp', quality });
    const required = kind === 'artwork' || kind === 'master';
    if (exact && result.type !== 'image/png' && (await webpChunk(result))?.type !== 'VP8L') {
      return { blob: required ? await canvas.convertToBlob({ type: 'image/png' }) : source, ...previews };
    }
    if (kind === 'master') return { blob: await savedPhoto(result, true) ?? result, ...previews };
    return { blob: !required && result.size >= source.size ? source : result, ...previews };
  } finally {
    bitmap.close();
    if (canvas) canvas.width = 1;
  }
}

const worker = self as unknown as DedicatedWorkerGlobalScope;
worker.onmessage = async ({ data }: MessageEvent<ImageJob>) => {
  try {
    worker.postMessage(await prepare(data));
  } catch {
    // Unsupported decoders and exhausted canvas budgets use the standard save path.
    worker.postMessage(null);
  }
};
