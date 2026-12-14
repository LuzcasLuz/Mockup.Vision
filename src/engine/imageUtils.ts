/**
 * Fast browser-native image decoding, resizing, slicing, and encoding utilities.
 * Always closes ImageBitmaps explicitly to keep GPU/RAM usage minimal at 4K/8K.
 */

const VIDEO_EXT_RE = /\.(mp4|m4v|mov|webm|ogv|ogg|mkv)$/i;
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|svg|avif|bmp|heic|heif)$/i;

export function isVideoFile(file: { type?: string; name?: string }): boolean {
  if (file.type && file.type.startsWith('video/')) return true;
  if (file.name && VIDEO_EXT_RE.test(file.name)) return true;
  return false;
}

export function isImageFile(file: { type?: string; name?: string }): boolean {
  if (file.type && file.type.startsWith('image/')) return true;
  if (file.name && IMAGE_EXT_RE.test(file.name)) return true;
  return false;
}

export function isArtworkDrag(data: DataTransfer): boolean {
  return data.types.some(type => type === 'Files' || type === 'text/html' || type === 'text/uri-list');
}

/** Read the transfer synchronously, while the paste or drop event still owns it. */
export function artworkFiles(data: DataTransfer): File[] {
  const files = Array.from(data.files);
  if (!files.length) {
    for (const item of Array.from(data.items)) {
      const file = item.kind === 'file' && item.getAsFile();
      if (file) files.push(file);
    }
  }
  if (files.length) return files.filter(file => isImageFile(file) || isVideoFile(file));

  // Some apps drag an inline image instead of a file. Never fetch external URLs.
  const uri = data.getData('text/uri-list').trim();
  const inline = uri.startsWith('data:image/') ? uri
    : data.getData('text/html').match(/<img\b[^>]*?\ssrc=["'](data:image\/[^"']+)["']/i)?.[1];
  const match = inline?.match(/^data:(image\/[\w.+-]+);base64,([a-z0-9+/=\s]+)$/i);
  if (!match) return [];
  try {
    const blob = base64ToBlob(match[2], match[1]);
    return [new File([blob], 'Artwork', { type: blob.type })];
  } catch {
    return [];
  }
}

/**
 * Single-pass artwork image decoder for huge photos (e.g. 24MP-50MP PNG/JPG/SVG):
 * Decodes ONCE and produces:
 * - `fullBitmap`: up to 8192px crisp ImageBitmap for 4K/8K exports
 * - `previewBitmap`: lightweight <=1280px GPU proxy for locked 120fps dragging/resizing
 * - `previewUrl`: tiny <=1024px WebP/PNG Blob URL for instant Left Canvas DOM rendering
 */
export async function decodeArtworkImage(
  blob: Blob,
  opts?: { fullMaxDim?: number; previewMaxDim?: number; createPreviewUrl?: boolean }
): Promise<{
  width: number;
  height: number;
  fullBitmap: ImageBitmap;
  previewBitmap: ImageBitmap;
  previewUrl?: string;
}> {
  const fullMax = opts?.fullMaxDim ?? 8192;
  const previewMax = opts?.previewMaxDim ?? 1280;
  const raw = await blobToImageBitmap(blob);
  const origW = raw.width;
  const origH = raw.height;
  const maxOrig = Math.max(origW, origH);

  let fullBitmap = raw;
  if (maxOrig > fullMax) {
    const s = fullMax / maxOrig;
    const fw = Math.max(1, Math.round(origW * s));
    const fh = Math.max(1, Math.round(origH * s));
    fullBitmap = await createImageBitmap(raw, {
      resizeWidth: fw,
      resizeHeight: fh,
      resizeQuality: 'high',
    });
    raw.close();
  }

  let previewBitmap: ImageBitmap;
  let previewUrl: string | undefined;

  if (Math.max(fullBitmap.width, fullBitmap.height) > previewMax) {
    const ps = previewMax / Math.max(fullBitmap.width, fullBitmap.height);
    const pw = Math.max(1, Math.round(fullBitmap.width * ps));
    const ph = Math.max(1, Math.round(fullBitmap.height * ps));

    const canvas = new OffscreenCanvas(pw, ph);
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(fullBitmap, 0, 0, pw, ph);
      previewBitmap = await createImageBitmap(canvas);
      // Fast WebP proxy keeps alpha transparency cleanly for DOM <img>!
      if (opts?.createPreviewUrl !== false) {
        try {
          const proxyBlob = await canvas.convertToBlob({ type: 'image/webp', quality: 0.88 });
          previewUrl = URL.createObjectURL(proxyBlob);
        } catch {
          // Use the original URL when WebP encoding is unavailable.
        }
      }
    } else {
      previewBitmap = await createImageBitmap(fullBitmap, {
        resizeWidth: pw,
        resizeHeight: ph,
        resizeQuality: 'medium',
      });
    }
  } else {
    previewBitmap = await createImageBitmap(fullBitmap);
  }

  return {
    width: origW,
    height: origH,
    fullBitmap,
    previewBitmap,
    previewUrl,
  };
}

/**
 * Generates a tiny 128px pre-downscaled ambient backdrop Blob URL so CSS blur never
 * forces the browser compositor to Gaussian-blur a 4K/8K image on every frame!
 */
export async function createAmbientBackdropUrl(sourceBlob: Blob, maxDim = 128): Promise<string> {
  const bmp = await createImageBitmap(sourceBlob);
  try {
    const s = Math.min(1, maxDim / Math.max(bmp.width, bmp.height));
    const w = Math.max(8, Math.round(bmp.width * s));
    const h = Math.max(8, Math.round(bmp.height * s));
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    if (!ctx) return URL.createObjectURL(sourceBlob);
    ctx.drawImage(bmp, 0, 0, w, h);
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.78 });
    return URL.createObjectURL(blob);
  } finally {
    bmp.close();
  }
}

/**
 * Decodes ANY image Blob — including vector SVGs (`image/svg+xml`) which Chromium's
 * `createImageBitmap(blob)` rejects natively — into a crisp high-res ImageBitmap.
 */
export async function blobToImageBitmap(blob: Blob): Promise<ImageBitmap> {
  const isSvg =
    blob.type === 'image/svg+xml' ||
    (blob instanceof File && blob.name.toLowerCase().endsWith('.svg'));

  if (!isSvg) {
    try {
      return await createImageBitmap(blob);
    } catch {
      // Fall through to HTMLImageElement decoder
    }
  }

  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    await img.decode();

    let w = img.naturalWidth || 1024;
    let h = img.naturalHeight || 1024;
    // Supersample crisp vector SVGs up to 2048px for sharp 4K/8K perspective warps
    if (isSvg && Math.max(w, h) < 2048) {
      const scale = 2048 / Math.max(w, h);
      w = Math.round(w * scale);
      h = Math.round(h * scale);
    }

    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Could not create OffscreenCanvas for image decode');
    ctx.drawImage(img, 0, 0, w, h);
    return await createImageBitmap(canvas);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function blobToBase64(blob: Blob): Promise<{ base64: string; mimeType: string }> {
  // Avoid building a second multi-megabyte binary string on the UI thread.
  if (typeof FileReader !== 'undefined') {
    const url = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = () => reject(new Error('Could not read the image.'));
      reader.readAsDataURL(blob);
    });
    return { base64: url.slice(url.indexOf(',') + 1), mimeType: blob.type || 'image/png' };
  }
  const buf = await blob.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return {
    base64: btoa(binary),
    mimeType: blob.type || 'image/png',
  };
}

export function base64ToBlob(base64: string, mimeType = 'image/png'): Blob {
  const clean = base64.includes(',') ? base64.split(',')[1] : base64;
  const bin = atob(clean);
  const len = bin.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

export async function blobToRgba(
  blob: Blob,
  maxDim?: number,
  smooth = true
): Promise<{ rgba: Uint8Array; width: number; height: number; origWidth: number; origHeight: number }> {
  const bmp = await createImageBitmap(blob);
  const origWidth = bmp.width;
  const origHeight = bmp.height;

  let width = origWidth;
  let height = origHeight;
  if (maxDim && Math.max(width, height) > maxDim) {
    const s = maxDim / Math.max(width, height);
    width = Math.max(1, Math.round(width * s));
    height = Math.max(1, Math.round(height * s));
  }

  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    bmp.close();
    throw new Error('Could not initialize OffscreenCanvas 2D context');
  }
  ctx.imageSmoothingEnabled = smooth;
  ctx.drawImage(bmp, 0, 0, width, height);
  bmp.close();

  const imgData = ctx.getImageData(0, 0, width, height);
  return {
    rgba: new Uint8Array(imgData.data.buffer),
    width,
    height,
    origWidth,
    origHeight,
  };
}

export async function rgbaToBlob(
  rgba: Uint8Array,
  width: number,
  height: number,
  mimeType: 'image/png' | 'image/webp' | 'image/jpeg' = 'image/png',
  quality = 0.96
): Promise<Blob> {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not initialize OffscreenCanvas 2D context');
  const clamped = new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.byteLength);
  const imgData = new ImageData(new Uint8ClampedArray(clamped), width, height);
  ctx.putImageData(imgData, 0, 0);
  return canvas.convertToBlob({ type: mimeType, quality });
}

export async function sliceBlobRects(
  sourceBlob: Blob,
  rects: Array<{ x: number; y: number; w: number; h: number }>,
  onSlice?: (blob: Blob) => void
): Promise<Array<{ blob: Blob; width: number; height: number }>> {
  const bmp = await createImageBitmap(sourceBlob);
  const results: Array<{ blob: Blob; width: number; height: number }> = [];
  try {
    for (const r of rects) {
      const w = Math.max(1, Math.min(r.w, bmp.width - r.x));
      const h = Math.max(1, Math.min(r.h, bmp.height - r.y));
      const canvas = new OffscreenCanvas(w, h);
      const ctx = canvas.getContext('2d');
      if (!ctx) continue;
      ctx.drawImage(bmp, r.x, r.y, w, h, 0, 0, w, h);
      const blob = await canvas.convertToBlob({ type: 'image/png' });
      results.push({ blob, width: w, height: h });
      onSlice?.(blob);
    }
    return results;
  } finally {
    bmp.close();
  }
}

export async function createThumbnailBlob(sourceBlob: Blob, maxDim = 512): Promise<Blob> {
  const bmp = await createImageBitmap(sourceBlob);
  try {
    return await encodeBitmap(bmp, maxDim, { type: 'image/webp', quality: 0.88 });
  } finally {
    bmp.close();
  }
}

// Blobs are immutable. A photo and its references are measured by several maps.
const dimensions = new WeakMap<Blob, { width: number; height: number }>();
export async function loadImageDimensions(blob: Blob): Promise<{ width: number; height: number }> {
  const cached = dimensions.get(blob);
  if (cached) return cached;
  const bmp = await blobToImageBitmap(blob);
  const dims = { width: bmp.width, height: bmp.height };
  bmp.close();
  dimensions.set(blob, dims);
  return dims;
}

export async function loadVideoMetadata(
  blob: Blob
): Promise<{ width: number; height: number; duration: number }> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.muted = true;
    video.defaultMuted = true;
    video.setAttribute('muted', '');
    video.playsInline = true;
    video.setAttribute('playsinline', '');

    let settled = false;
    const finish = (ok: boolean, info?: { width: number; height: number; duration: number }) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      video.onloadedmetadata = null;
      video.onerror = null;
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(url);
      if (ok && info) resolve(info);
      else reject(new Error('This browser could not decode the video. Try MP4 H.264 or WebM.'));
    };

    const timer = window.setTimeout(() => {
      finish(true, { width: 1280, height: 720, duration: 5 });
    }, 5000);

    video.onloadedmetadata = () => {
      finish(true, {
        width: video.videoWidth || 1280,
        height: video.videoHeight || 720,
        duration: Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 5,
      });
    };
    video.onerror = () => finish(false);
    video.src = url;
    video.load();
  });
}

export async function resizeBlobToMatch(
  sourceBlob: Blob,
  targetW: number,
  targetH: number,
  smooth = true
): Promise<Uint8Array> {
  const bmp = await createImageBitmap(sourceBlob);
  const canvas = new OffscreenCanvas(targetW, targetH);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    bmp.close();
    throw new Error('Could not create OffscreenCanvas context');
  }
  ctx.imageSmoothingEnabled = smooth;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, 0, 0, targetW, targetH);
  bmp.close();
  return new Uint8Array(ctx.getImageData(0, 0, targetW, targetH).data.buffer);
}

/** Only pass rendered pixels across the upload boundary. Never fall back to source bytes. */
export async function imagePixels(blob: Blob, maxSide = Infinity): Promise<Blob> {
  const bmp = await blobToImageBitmap(blob);
  try {
    return await encodeBitmap(bmp, maxSide);
  } finally {
    bmp.close();
  }
}

/** The caller owns the decoded pixels and may encode several sizes before closing them. */
export async function encodeBitmap(bmp: ImageBitmap, maxSide = Infinity, format?: ImageEncodeOptions | 'reference', minSide = 1) {
  const scale = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
  const w = Math.max(minSide, Math.round(bmp.width * scale));
  const h = Math.max(minSide, Math.round(bmp.height * scale));
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not prepare a metadata-free image.');
  ctx.drawImage(bmp, 0, 0, w, h);
  if (format === 'reference') {
    // Compress only the photo sent to the model. Preserve transparent inputs.
    format = { type: 'image/png' };
    if (w * h >= 1_000_000) {
      const { data } = ctx.getImageData(0, 0, w, h);
      let i = 3;
      while (i < data.length && data[i] === 255) i += 4;
      if (i >= data.length) format = { type: 'image/jpeg', quality: 0.95 };
    }
  }
  // Large photographs need a bounded upload size. Keep artwork and masks lossless.
  const blob = await canvas.convertToBlob(format ?? (Number.isFinite(maxSide) && w * h > 4_000_000
    ? { type: 'image/jpeg', quality: 0.97 } : { type: 'image/png' }));
  dimensions.set(blob, { width: w, height: h });
  return blob;
}
