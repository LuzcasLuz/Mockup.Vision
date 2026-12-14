import type { MockupScene } from '../types/mockup';
import { blobToRgba, rgbaToBlob } from './imageUtils';

export const MAX_MASK_OFFSET = 8;
export const DEFAULT_MASK_OFFSET = 2;
export const MASK_OFFSET_STEP = 0.25;

export function maskOffsetPx(value = 0) {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value / MASK_OFFSET_STEP) * MASK_OFFSET_STEP;
  return Math.max(-MAX_MASK_OFFSET, Math.min(MAX_MASK_OFFSET, rounded));
}

// Units are full photo pixels, even when editing a crop or rendering a thumbnail.
export function maskRadius(scene: MockupScene, width: number) {
  if (!(scene.masterWidth > 0)) return 0;
  return maskOffsetPx(scene.compositing.maskOffset) * width / scene.masterWidth;
}

// Use a round footprint. Include the crossings of the perimeter with the
// pixel grid so fractional radii and thin details survive on sloping edges.
function disk(radius: number, w: number) {
  const samples = [];
  function tap(dx: number, dy: number) {
    const x = Math.floor(dx), y = Math.floor(dy);
    const fx = dx - x, fy = dy - y;
    return {
      x, y, delta: (y * w + x) * 4, d2: dx * dx + dy * dy,
      a: (1 - fx) * (1 - fy), b: fx * (1 - fy), c: (1 - fx) * fy, d: fx * fy,
    };
  }
  // Bound the sample count for imported masks much larger than the photo.
  const step = Math.max(1, Math.ceil(radius / 24));
  const n = Math.floor(radius / step);
  for (let y = -n * step; y <= n * step; y += step) {
    const edge = Math.sqrt(Math.max(0, radius * radius - y * y));
    for (let x = -Math.floor(edge / step) * step; x <= edge; x += step) {
      if (x || y) samples.push(tap(x, y));
    }
    if (edge % step) {
      samples.push(tap(edge, y), tap(-edge, y), tap(y, edge), tap(y, -edge));
    }
  }
  // Additional directions for small radii, particularly subpixel adjustments.
  for (let i = 1; i < 16; i++) {
    if (i % 4) samples.push(tap(radius * Math.cos(i * Math.PI / 8), radius * Math.sin(i * Math.PI / 8)));
  }
  return samples.sort((a, b) => a.d2 - b.d2);
}

const tile = 8;
function edgeTiles(src: Uint8Array, w: number, h: number, halo: number) {
  const starts: number[] = [];
  for (let top = 0; top < h; top += tile) {
    for (let left = 0; left < w; left += tile) {
      const right = Math.min(w, left + tile), bottom = Math.min(h, top + tile);
      // Most of the image is untouched. Only visit pixels near a change of alpha.
      const x0 = Math.max(0, left - halo), x1 = Math.min(w, right + halo);
      const y0 = Math.max(0, top - halo), y1 = Math.min(h, bottom + halo);
      const first = src[(y0 * w + x0) * 4 + 3];
      let flat = true;
      for (let y = y0; flat && y < y1; y++) {
        for (let p = (y * w + x0) * 4 + 3; p < (y * w + x1) * 4; p += 4) {
          if (src[p] !== first) { flat = false; break; }
        }
      }
      if (!flat) starts.push(top * w + left);
    }
  }
  return starts;
}

// Grayscale dilation/erosion of the union of the printable regions. Never
// offset pages independently: doing so would create a gap at their seam.
// RGB carries categorical data and must never be averaged between faces.
// The caller owns the immutable source. During a drag we reuse the preview
// buffer and only revisit tiles within reach of a changing edge.
export function createMaskAdjuster(src: Uint8Array, w: number, h: number) {
  let covered = 0;
  let starts: number[] = [];
  return (radius: number, previous?: Uint8Array) => {
    if (!radius || !Number.isFinite(radius)) return src;
    const grow = radius > 0, limit = grow ? 255 : 0;
    const samples = disk(Math.abs(radius), w);
    const halo = Math.ceil(Math.abs(radius));
    if (halo > covered) {
      starts = edgeTiles(src, w, h, halo);
      covered = halo;
    }
    const out = previous && previous !== src && previous.length === src.length ? previous : new Uint8Array(src.length);
    out.set(src);
    for (const start of starts) {
      const left = start % w, top = (start - left) / w;
      const right = Math.min(w, left + tile), bottom = Math.min(h, top + tile);
      for (let y = top; y < bottom; y++) {
        for (let x = left; x < right; x++) {
          const i = (y * w + x) * 4 + 3;
          let best = src[i], owner = i;
          if (best === limit) continue;
          const border = x < halo || y < halo || x >= w - halo || y >= h - halo;
          for (let k = 0; k < samples.length; k++) {
            const s = samples[k];
            let a = i + s.delta, next = 4, stride = w * 4;
            if (border) {
              const sx = x + s.x, sy = y + s.y;
              const ax = Math.max(0, Math.min(w - 1, sx)), ay = Math.max(0, Math.min(h - 1, sy));
              a = (ay * w + ax) * 4 + 3;
              if (sx !== ax || ax === w - 1) next = 0;
              if (sy !== ay || ay === h - 1) stride = 0;
            }
            let alpha = src[a], id = a;
            if (s.a !== 1) {
              const b = a + next, c = a + stride, d = b + stride;
              const wa = src[a] * s.a, wb = src[b] * s.b, wc = src[c] * s.c, wd = src[d] * s.d;
              alpha = wa + wb + wc + wd;
              if (grow && alpha > best && src[i] < 39) {
                const max = Math.max(wa, wb, wc, wd);
                id = max === wa ? a : max === wb ? b : max === wc ? c : d;
              }
            }
            if (grow ? alpha > best : alpha < best) {
              best = alpha;
              owner = id;
              if (best === limit) break;
            }
          }
          out[i] = Math.round(best);
          if (grow && src[i] < 39 && owner !== i) {
            // Very low alpha cannot encode a reliable label after PNG premultiplication.
            out[i - 3] = src[owner - 3];
            out[i - 2] = src[owner - 2];
            out[i - 1] = src[owner - 1];
          }
        }
      }
    }
    return out;
  };
}

export function offsetMaskPixels(src: Uint8Array, w: number, h: number, radius: number) {
  return createMaskAdjuster(src, w, h)(radius);
}

export async function appliedMaskPixels(scene: MockupScene) {
  const { rgba, width, height } = await blobToRgba(scene.layers.maskBlob);
  return { rgba: offsetMaskPixels(rgba, width, height, maskRadius(scene, width)), width, height };
}

export async function appliedMaskBlob(scene: MockupScene) {
  if (!maskOffsetPx(scene.compositing.maskOffset)) return scene.layers.maskBlob;
  const { rgba, width, height } = await appliedMaskPixels(scene);
  return rgbaToBlob(rgba, width, height);
}
