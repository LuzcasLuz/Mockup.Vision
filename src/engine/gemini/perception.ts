import { clamp } from '../placements';
import { rgbaToBlob } from '../imageUtils';
import { computeAlphaMaskBbox } from '../cutoutUtils';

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

export async function objectAlpha(pixels: Uint8Array, w: number, h: number, grid?: { labels: Uint8Array; w: number; h: number }) {
  const alpha = new Uint8Array(w * h);
  let opaque = 0,
    holes = 0,
    inside = 0,
    outside = 0;
  for (let i = 0; i < alpha.length; i++) {
    alpha[i] = pixels[4 * i + 3];
    if (alpha[i] > 190) opaque++;
    if (alpha[i] < 10) holes++;
    if (grid && grid.labels[Math.floor((Math.floor(i / w) + .5) * grid.h / h) * grid.w +
      Math.floor((i % w + .5) * grid.w / w)]) {
      inside++;
      if (alpha[i] < 64) outside++;
    }
    pixels.fill(255, 4 * i, 4 * i + 3);
  }
  if (opaque < 16 || holes < 16 || outside > inside * 0.1)
    throw new Error('The cutout is opaque, empty or misaligned.');
  return {
    objectMaskBlob: await rgbaToBlob(pixels, w, h, 'image/png'),
    objectBbox: computeAlphaMaskBbox(alpha, w, h, 20),
  };
}
