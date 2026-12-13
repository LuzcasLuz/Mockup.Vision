import type { MockupScene } from '../types/mockup';

/**
 * Computes the tightest normalized viewRect [x, y, w, h] around the isolated hero mockup object
 * with only minimal breathing margin around the object silhouette (for both centered max-scale
 * Studio display and tight transparent PNG export).
 */
export function getTightObjectViewRect(
  scene: MockupScene,
  marginRatio = 0.018
): [number, number, number, number] {
  const bbox = scene.layers.objectBbox;
  if (!bbox) {
    return [scene.crop.x, scene.crop.y, scene.crop.w, scene.crop.h];
  }

  const [minX, minY, maxX, maxY] = bbox;
  const objW = Math.max(0.02, maxX - minX);
  const objH = Math.max(0.02, maxY - minY);

  // Convert minimal margin relative to the object's longest side in master pixel space
  const objPxW = objW * scene.masterWidth;
  const objPxH = objH * scene.masterHeight;
  const padPx = Math.max(6, Math.round(Math.max(objPxW, objPxH) * marginRatio));

  const padX = padPx / Math.max(1, scene.masterWidth);
  const padY = padPx / Math.max(1, scene.masterHeight);

  const x0 = Math.max(0, minX - padX);
  const y0 = Math.max(0, minY - padY);
  const x1 = Math.min(1, maxX + padX);
  const y1 = Math.min(1, maxY + padY);

  return [x0, y0, Math.max(0.02, x1 - x0), Math.max(0.02, y1 - y0)];
}

/**
 * Returns the active normalized viewRect [x, y, w, h] taking into account Transparent Cutout mode
 * vs normal Crop mode.
 */
export function getActiveSceneViewRect(
  scene: MockupScene,
  opts?: { forExport?: boolean; ignoreCropEdit?: boolean }
): [number, number, number, number] {
  if (scene.transparentBg && scene.layers.objectMaskBlob && scene.layers.objectBbox) {
    return getTightObjectViewRect(scene, 0.014);
  }
  if (!opts?.forExport && !opts?.ignoreCropEdit && scene.crop.active) {
    return [0, 0, 1, 1];
  }
  return [scene.crop.x, scene.crop.y, scene.crop.w, scene.crop.h];
}

/**
 * Cleans a raw binary foreground mask (0/1) returned by Gemini object segmentation:
 * 1. Unions with editable surface mask pixels so editable areas are NEVER cut off.
 * 2. Keeps only primary foreground connected components (removes stray background specks).
 * 3. Fills small interior holes (< 4% of object area, e.g. dark keyboard keys / notches)
 *    while preserving genuine large cutouts (e.g. mug handles).
 * Returns cleaned 0/1 Uint8Array.
 */
export function cleanObjectMaskBinary(
  rawRgba: Uint8Array,
  width: number,
  height: number,
  surfaceLabelMap?: Uint8Array,
  preserveGaps = false
): Uint8Array {
  const n = width * height;
  const bin = new Uint8Array(n);

  for (let i = 0; i < n; i++) {
    const r = rawRgba[i * 4];
    const g = rawRgba[i * 4 + 1];
    const b = rawRgba[i * 4 + 2];
    const luma = 0.299 * r + 0.587 * g + 0.114 * b;
    const isSurface = surfaceLabelMap ? surfaceLabelMap[i] > 0 : false;
    bin[i] = luma >= 120 || isSurface ? 1 : 0;
  }

  // 1. Connected-component filtering on foreground (bin === 1)
  const compId = new Int32Array(n);
  const queue = new Int32Array(n);
  const compSizes: number[] = [0];
  const compTouchesSurface: boolean[] = [false];
  let nextComp = 1;

  for (let i = 0; i < n; i++) {
    if (bin[i] !== 1 || compId[i] !== 0) continue;
    const cid = nextComp++;
    let head = 0;
    let tail = 0;
    queue[tail++] = i;
    compId[i] = cid;
    let size = 0;
    let touchesSurface = false;

    while (head < tail) {
      const idx = queue[head++];
      size++;
      if (surfaceLabelMap && surfaceLabelMap[idx] > 0) {
        touchesSurface = true;
      }
      const x = idx % width;
      const y = (idx - x) / width;

      if (x > 0) {
        const nb = idx - 1;
        if (bin[nb] === 1 && compId[nb] === 0) {
          compId[nb] = cid;
          queue[tail++] = nb;
        }
      }
      if (x + 1 < width) {
        const nb = idx + 1;
        if (bin[nb] === 1 && compId[nb] === 0) {
          compId[nb] = cid;
          queue[tail++] = nb;
        }
      }
      if (y > 0) {
        const nb = idx - width;
        if (bin[nb] === 1 && compId[nb] === 0) {
          compId[nb] = cid;
          queue[tail++] = nb;
        }
      }
      if (y + 1 < height) {
        const nb = idx + width;
        if (bin[nb] === 1 && compId[nb] === 0) {
          compId[nb] = cid;
          queue[tail++] = nb;
        }
      }
    }

    compSizes.push(size);
    compTouchesSurface.push(touchesSurface);
  }

  let largestSize = 0;
  let largestCid = 0;
  for (let cid = 1; cid < nextComp; cid++) {
    if (compSizes[cid] > largestSize) {
      largestSize = compSizes[cid];
      largestCid = cid;
    }
  }

  const keep = new Uint8Array(nextComp);
  const anyTouches = compTouchesSurface.some(Boolean);
  for (let cid = 1; cid < nextComp; cid++) {
    if (
      cid === largestCid ||
      compTouchesSurface[cid] ||
      (!anyTouches && compSizes[cid] >= largestSize * 0.25)
    ) {
      keep[cid] = 1;
    }
  }

  const cleaned = new Uint8Array(n);
  let fgCount = 0;
  for (let i = 0; i < n; i++) {
    if (compId[i] > 0 && keep[compId[i]] === 1) {
      cleaned[i] = 1;
      fgCount++;
    }
  }

  // Enclosed gaps between instances and real openings must remain transparent.
  if (preserveGaps) return cleaned;

  // 2. Flood-fill background from border so we identify interior holes and fill small ones (< 4% fgCount)
  const bgVisited = new Uint8Array(n);
  let head = 0;
  let tail = 0;

  const seedBg = (idx: number) => {
    if (cleaned[idx] === 0 && bgVisited[idx] === 0) {
      bgVisited[idx] = 1;
      queue[tail++] = idx;
    }
  };
  for (let x = 0; x < width; x++) {
    seedBg(x);
    seedBg((height - 1) * width + x);
  }
  for (let y = 0; y < height; y++) {
    seedBg(y * width);
    seedBg(y * width + (width - 1));
  }
  while (head < tail) {
    const idx = queue[head++];
    const x = idx % width;
    const y = (idx - x) / width;
    if (x > 0) seedBg(idx - 1);
    if (x + 1 < width) seedBg(idx + 1);
    if (y > 0) seedBg(idx - width);
    if (y + 1 < height) seedBg(idx + width);
  }

  // Group remaining unvisited background pixels (interior holes) and fill any small hole (< 4% object area)
  const maxHolePixels = Math.max(32, Math.round(fgCount * 0.04));
  const holeQueue = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    if (cleaned[i] !== 0 || bgVisited[i] !== 0) continue;
    let hh = 0;
    let ht = 0;
    bgVisited[i] = 1;
    holeQueue[ht++] = i;
    while (hh < ht) {
      const idx = holeQueue[hh++];
      const x = idx % width;
      const y = (idx - x) / width;
      const tryNb = (nb: number) => {
        if (cleaned[nb] === 0 && bgVisited[nb] === 0) {
          bgVisited[nb] = 1;
          holeQueue[ht++] = nb;
        }
      };
      if (x > 0) tryNb(idx - 1);
      if (x + 1 < width) tryNb(idx + 1);
      if (y > 0) tryNb(idx - width);
      if (y + 1 < height) tryNb(idx + width);
    }
    if (ht <= maxHolePixels) {
      for (let k = 0; k < ht; k++) {
        cleaned[holeQueue[k]] = 1;
      }
    }
  }

  return cleaned;
}

/**
 * Computes exact tight normalized bounding box [minX, minY, maxX, maxY] over an alpha mask.
 */
export function computeAlphaMaskBbox(
  alpha: Uint8Array,
  width: number,
  height: number,
  threshold = 20
): [number, number, number, number] {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (alpha[row + x] >= threshold) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (maxX <= minX || maxY <= minY) {
    return [0.05, 0.05, 0.95, 0.95];
  }

  return [
    minX / width,
    minY / height,
    (maxX + 1) / width,
    (maxY + 1) / height,
  ];
}

/**
 * Final pixel-exact alpha trim on a rendered transparent export OffscreenCanvas so the exported PNG
 * leaves only the absolute minimum transparent margin around the isolated object.
 */
export function trimTransparentCanvas(
  source: OffscreenCanvas,
  marginRatio = 0.01
): OffscreenCanvas {
  const w = source.width;
  const h = source.height;
  const ctx = source.getContext('2d', { willReadFrequently: true });
  if (!ctx || w < 8 || h < 8) return source;

  const img = ctx.getImageData(0, 0, w, h).data;
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < h; y++) {
    const row = y * w * 4;
    for (let x = 0; x < w; x++) {
      if (img[row + x * 4 + 3] >= 10) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (maxX <= minX || maxY <= minY) return source;

  const contentW = maxX - minX + 1;
  const contentH = maxY - minY + 1;
  const pad = Math.max(4, Math.round(Math.max(contentW, contentH) * marginRatio));

  const outW = contentW + pad * 2;
  const outH = contentH + pad * 2;

  // If already tightly framed within 4px, return original without extra copy
  if (Math.abs(outW - w) <= 4 && Math.abs(outH - h) <= 4 && minX <= pad + 2 && minY <= pad + 2) {
    return source;
  }

  const trimmed = new OffscreenCanvas(outW, outH);
  const tctx = trimmed.getContext('2d');
  if (!tctx) return source;
  tctx.clearRect(0, 0, outW, outH);
  tctx.drawImage(source, minX, minY, contentW, contentH, pad, pad, contentW, contentH);
  return trimmed;
}
