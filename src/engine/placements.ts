import type { ArtworkPlacement, CompositingSettings, Point2D } from '../types/mockup';

// The green channel is a categorical label. Reserve a gap between values for
// rounding when the browser premultiplies and unpremultiplies the PNG edge.
export const MAX_PLACEMENTS = 32;
export const LABEL_STEP = 7;
export const GRID = 65;
export const placementIndex = (green: number) => Math.round(green / LABEL_STEP) - 1;
export const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export const boardAspect = (value: number) => clamp(value || 1, .1, 10);

export function projectPoint(m: number[], x: number, y: number): Point2D {
  const w = m[6] * x + m[7] * y + m[8];
  return { x: (m[0] * x + m[1] * y + m[2]) / w, y: (m[3] * x + m[4] * y + m[5]) / w };
}

const meshSize = (p?: ArtworkPlacement) => (p?.mesh?.length === 33 * 33 * 2 ? 33 : GRID);

export function meshAtlas(placements: ArtworkPlacement[]) {
  const GRID = meshSize(placements.find((p) => p.mesh));
  const stride = GRID * GRID * 2;
  const data = new Float32Array(placements.length * stride);
  placements.forEach((p, i) => {
    if (p.mesh?.length === stride) data.set(p.mesh, i * stride);
  });
  return { width: GRID, height: GRID * placements.length, data };
}

/** Matches the GPU sampler. Interpolate inside one tile, never across patch boundaries. */
export function warpUv(p: ArtworkPlacement, settings: CompositingSettings, u: number, v: number) {
  const GRID = meshSize(p);
  const strength = p.strength ?? settings.displacementStrength;
  const grid = p.mesh;
  if (!grid) return { x: u, y: v };
  const x = clamp(u, 0, 1) * (GRID - 1),
    y = clamp(v, 0, 1) * (GRID - 1);
  const i = Math.min(GRID - 2, Math.floor(x)),
    j = Math.min(GRID - 2, Math.floor(y));
  const a = x - i,
    b = y - j,
    k = 2 * (j * GRID + i),
    row = GRID * 2;
  const sample = (n: number) =>
    (grid[n] * (1 - a) + grid[n + 2] * a) * (1 - b) + (grid[n + row] * (1 - a) + grid[n + row + 2] * a) * b;
  if (p.shape === 'cylinder')
    return {
      x: 0.5 + (u + strength * sample(k) - 0.5) / Math.max(0.25, settings.wrapSpan) + settings.wrapOffsetU,
      y: v + strength * sample(k + 1),
    };
  const xWarp = u + strength * sample(k);
  return {
    x: p.interval ? p.interval[0] + (p.interval[1] - p.interval[0]) * xWarp : xWarp,
    y: v + strength * sample(k + 1),
  };
}

// At a cylinder's silhouette several mesh columns can have the same U.
// When the local derivative vanishes, bracket the target from both sides.
// Outside the grid the shader clamps only the displacement, so the remaining
// distance is linear, including for designs that extend past the label.
function invertAxis(sample: (t: number) => number, target: number, scale = 1) {
  const start = sample(0), end = sample(1);
  if (target < start) return (target - start) * scale;
  if (target > end) return 1 + (target - end) * scale;
  let lo = 0, hi = 1;
  for (let i = 0; i < 18; i++) {
    const mid = (lo + hi) / 2;
    if (sample(mid) < target) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** Local inverse for editing and Smart Object envelopes. Retain the best point at a fold. */
export function unwarpUv(p: ArtworkPlacement, settings: CompositingSettings, u: number, v: number) {
  if (!p.mesh) return { x: u, y: v };
  let x =
      p.shape === 'cylinder'
        ? 0.5 + (u - 0.5 - settings.wrapOffsetU) * Math.max(0.25, settings.wrapSpan)
        : p.interval
          ? (u - p.interval[0]) / (p.interval[1] - p.interval[0])
          : u,
    y = v;
  let best = { x, y },
    error = Infinity;
  const step = 0.001;
  for (let i = 0; i < 8; i++) {
    const q = warpUv(p, settings, x, y),
      du = u - q.x,
      dv = v - q.y;
    const residual = du * du + dv * dv;
    if (residual < error) {
      best = { x, y };
      error = residual;
    }
    if (error < 1e-10) break;
    const px = warpUv(p, settings, x + step, y),
      py = warpUv(p, settings, x, y + step);
    const a = px.x - q.x,
      b = py.x - q.x,
      c = px.y - q.y,
      d = py.y - q.y;
    const det = a * d - b * c;
    if (Math.abs(det) < 1e-10) break;
    x += clamp((step * (d * du - b * dv)) / det, -0.25, 0.25);
    y += clamp((step * (a * dv - c * du)) / det, -0.25, 0.25);
  }
  if (p.shape === 'cylinder' && error > 1e-10) {
    y = best.y;
    for (let i = 0; i < 4; i++) {
      x = invertAxis(t => warpUv(p, settings, t, y).x, u, Math.max(0.25, settings.wrapSpan));
      y = invertAxis(t => warpUv(p, settings, x, t).y, v);
      const q = warpUv(p, settings, x, y);
      const residual = (q.x - u) ** 2 + (q.y - v) ** 2;
      if (residual < error) { best = { x, y }; error = residual; }
      if (error < 1e-10) break;
    }
  }
  return best;
}
