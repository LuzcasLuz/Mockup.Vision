import { clamp, placementIndex } from '../placements';
import { blobToRgba, rgbaToBlob } from '../imageUtils';
import { computeAlphaMaskBbox } from '../cutoutUtils';
import { subjectFromAnalysis } from '../progressSubject';
import type { Perception } from '../../types/mockup';
import type { StructuralAnalysis } from './prompts';

// Coordinate along the seven edges of the depth colour curve, with rounded
// elbows. Project onto the closest segment in RGB, never onto luminance.
// https://github.com/google-gemini/cookbook/blob/main/quickstarts/Promptable_visual_perception.ipynb
const path = [
  [0, 0, 0],
  [255, 0, 0],
  [255, 255, 0],
  [0, 255, 0],
  [0, 255, 255],
  [0, 0, 255],
  [255, 0, 255],
  [255, 255, 255],
];
const dirs = path.slice(1).map((p, i) => p.map((v, j) => (v - path[i][j]) / 255));
export function depthCoordinate(r: number, g: number, b: number) {
  let best = Infinity,
    t = 0;
  for (let i = 0; i < 7; i++) {
    const [x, y, z] = path[i],
      [dx, dy, dz] = dirs[i];
    const s = clamp((r - x) * dx + (g - y) * dy + (b - z) * dz, i ? 10 : 0, i === 6 ? 255 : 245);
    const d = (r - x - s * dx) ** 2 + (g - y - s * dy) ** 2 + (b - z - s * dz) ** 2;
    if (d < best) {
      best = d;
      t = i * 255 + s;
    }
    if (i === 0) continue;
    const [a, c, e] = dirs[i - 1];
    const u = 10 - ((r - x) * dx + (g - y) * dy + (b - z) * dz),
      v = 10 + (r - x) * a + (g - y) * c + (b - z) * e;
    if (u < 0 || v < 0 || u > 80 || v > 80) continue;
    const len = Math.sqrt(u * u + v * v) || 1;
    const l = 10 * (1 - u / len),
      k = 10 * (v / len - 1);
    const arc = (r - x - l * dx - k * a) ** 2 + (g - y - l * dy - k * c) ** 2 + (b - z - l * dz - k * e) ** 2;
    if (arc < best) {
      best = arc;
      t = i * 255 + l + k;
    }
  }
  return best > 80 ** 2 ? -1 : t / (255 * 7);
}
export function decodeDepth(data: Uint8Array) {
  const values = new Float32Array(data.length / 4);
  const cache = new Map<number, number>(),
    bins = new Uint32Array(4096);
  let invalid = 0;
  for (let i = 0; i < values.length; i++) {
    const k = i * 4,
      key = (data[k] << 16) | (data[k + 1] << 8) | data[k + 2];
    let t = cache.get(key);
    if (t === undefined) {
      t = depthCoordinate(data[k], data[k + 1], data[k + 2]);
      if (cache.size < 65536) cache.set(key, t);
    }
    if (t < 0) {
      invalid++;
      values[i] = NaN;
      continue;
    }
    // d = 10 * ((1-t)^(-1/2)-1) metres. Keep a bounded inverse range for focus.
    values[i] = Math.sqrt(1 - t);
    bins[Math.round(values[i] * 4095)]++;
  }
  if (invalid > values.length * 0.08) throw new Error('Unrecognized depth encoding.');
  function quantile(p: number) {
    let n = (values.length - invalid) * p;
    for (let i = 0; i < bins.length; i++) if ((n -= bins[i]) <= 0) return i / 4095;
    return 1;
  }
  const lo = quantile(0.005),
    span = Math.max(0.005, quantile(0.995) - lo);
  for (let i = 0; i < values.length; i++) {
    const v = Number.isFinite(values[i]) ? clamp((values[i] - lo) / span, 0, 1) : 0.5;
    data.fill(Math.round(v * 255), 4 * i, 4 * i + 3);
    data[i * 4 + 3] = 255;
  }
  return data;
}

export function decodeNormals(data: Uint8Array) {
  let invalid = 0;
  for (let k = 0; k < data.length; k += 4) {
    const x = 127.5 - data[k],
      y = data[k + 1] - 127.5,
      z = data[k + 2] - 127.5;
    const len = Math.sqrt(x * x + y * y + z * z);
    if (len < 72 || len > 175 || z < -25) {
      invalid++;
      data[k] = data[k + 1] = 128;
      data[k + 2] = 255;
    } else {
      data[k] = Math.round(127.5 * (1 + x / len));
      data[k + 1] = Math.round(127.5 * (1 + y / len));
      data[k + 2] = Math.round(127.5 * (1 + z / len));
    }
  }
  if (invalid > (data.length / 4) * 0.2) throw new Error('Unrecognized normal encoding.');
  return data;
}

export function gray(values: Uint8Array, w: number, h: number) {
  const rgba = new Uint8Array(values.length * 4);
  for (let i = 0; i < values.length; i++) {
    rgba.fill(values[i] ? 255 : 0, i * 4, i * 4 + 3);
    rgba[i * 4 + 3] = 255;
  }
  return rgbaToBlob(rgba, w, h, 'image/png');
}

type SurfaceGrid = { labels: Uint8Array; w: number; h: number };

/** The red channel is coverage for both red print and white body pixels.
 * The difference between red and neutral independently locates the print.
 * Previously saved photographic cutouts only have an alpha channel to check. */
export function readObjectMask(
  pixels: Uint8Array, w: number, h: number, grid: SurfaceGrid,
  format: 'product' | 'alpha', analysis?: StructuralAnalysis
) {
  if (Math.abs(w * grid.h / (h * grid.w) - 1) > .01) {
    throw new Error('The cutout framing differs from the photo. Retry the cutout.');
  }
  const registered = format === 'product';
  const alpha = new Uint8Array(w * h);
  const area = new Uint32Array(256), overlap = new Uint32Array(256);
  let opaque = 0, holes = 0, invalid = 0, print = 0, matched = 0, excess = 0;
  for (let y = 0; y < h; y++) {
    const row = Math.floor((y + .5) * grid.h / h) * grid.w;
    for (let x = 0; x < w; x++) {
      const i = y * w + x, k = i * 4;
      const id = grid.labels[row + Math.floor((x + .5) * grid.w / w)];
      let a = pixels[k + 3], mark = a >= 128;
      if (registered) {
        const r = pixels[k], g = pixels[k + 1], b = pixels[k + 2];
        if (a < 250 || Math.abs(g - b) > 32 || Math.max(g, b) > r + 32 ||
            (r > 32 && r < 223) || (g > 32 && g < 223)) invalid++;
        // Suppress near-black noise in the margins without binarizing the edge.
        a = r < 12 ? 0 : r > 243 ? 255 : r;
        mark = r - Math.max(g, b) >= 128;
      }
      alpha[i] = a;
      if (a > 190) opaque++;
      if (a < 10) holes++;
      if (id) {
        area[id]++;
        print++;
        if (mark) {
          overlap[id]++;
          matched++;
        }
      } else if (registered && mark) excess++;
    }
  }
  if (opaque < 16 || holes < 16 || invalid > alpha.length * .035)
    throw new Error('The product mask is empty, opaque or has unexpected colors. Retry the cutout.');
  // A large silhouette can contain 100% of the real display and still be
  // wrong. Check the marked area in both directions, and each small copy too.
  if (!print || matched < print * .9 || matched < (print + excess) * .8 ||
      area.some((n, id) => n >= 16 && overlap[id] < n * .8))
    throw new Error('The cutout does not align with the editable surfaces. Retry the cutout.');
  // Also catch a grossly enlarged body around a correctly marked display,
  // including old RGBA files. Labels and laptop screens can be much smaller
  // than their product, so this guard applies only to edge-to-edge products.
  const subject = analysis && subjectFromAnalysis(analysis);
  if ((subject === 'phone' || subject === 'tablet' || subject === 'poster' || subject === 'card') &&
      opaque > print * 2.25)
    throw new Error('The cutout is too large for the product in the photo. Retry the cutout.');
  return alpha;
}

export async function objectAlpha(
  pixels: Uint8Array, w: number, h: number, grid: SurfaceGrid,
  format: 'product' | 'alpha', analysis?: StructuralAnalysis
) {
  const alpha = readObjectMask(pixels, w, h, grid, format, analysis);
  for (let i = 0; i < alpha.length; i++) {
    pixels.fill(255, 4 * i, 4 * i + 3);
    pixels[4 * i + 3] = alpha[i];
  }
  return {
    objectMaskBlob: await rgbaToBlob(pixels, w, h, 'image/png'),
    objectBbox: computeAlphaMaskBbox(alpha, w, h, 20),
  };
}

export async function savedSurfaceGrid(mask: Blob): Promise<SurfaceGrid> {
  // Nearest-neighbor sampling avoids inventing IDs between adjacent surfaces.
  const { rgba, width: w, height: h } = await blobToRgba(mask, 1024, false);
  const labels = new Uint8Array(w * h);
  for (let i = 0; i < labels.length; i++) {
    if (rgba[4 * i + 3] >= 128) labels[i] = Math.max(1, placementIndex(rgba[4 * i + 1]) + 1);
  }
  return { labels, w, h };
}

/** Check an older applied mask before it can affect the blank template,
 * preview or export. Keep its source layer available for inspection. */
export async function validatedSavedCutout(mask: Blob, object: Blob | undefined, perception?: Perception) {
  if (!object || !perception) return object;
  if (perception.errors.cutout) return;
  try {
    const { rgba, width, height } = await blobToRgba(object, 1024);
    readObjectMask(rgba, width, height, await savedSurfaceGrid(mask), 'alpha', perception.analysis);
    return object;
  } catch (error) {
    perception.errors.cutout = error instanceof Error ? error.message.slice(0, 160) : 'Invalid cutout.';
    return;
  }
}
