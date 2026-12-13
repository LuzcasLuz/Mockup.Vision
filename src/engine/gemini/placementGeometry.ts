import type { ArtworkPlacement, MockupSurface, Point2D } from '../../types/mockup';
import { clamp, GRID, LABEL_STEP, projectPoint } from '../placements';
import type { PlacementMasks } from './placementMasks';

type Patch = PlacementMasks['patches'][number];
type Bounds = ArtworkPlacement['bbox'];
const N = GRID - 1;
const median = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;

/** Assign a binary fallback mask to projected regions, resolving overlap frontmost first. */
export function partitionPlacements(rgba: Uint8Array, patches: Patch[], width: number, height: number) {
  const labels = new Uint8Array(width * height);
  const distance = new Uint8Array(width * height).fill(255);
  for (let j = patches.length - 1; j >= 0; j--) {
    const { corners, hint, invH } = patches[j];
    const margin = hint.shape === 'plane' ? 0.04 : 0.2;
    const range = (axis: 'x' | 'y', size: number) => {
      const values = corners.map((p) => p[axis] * size);
      const lo = Math.min(...values),
        hi = Math.max(...values),
        pad = margin * (hi - lo);
      return [Math.max(0, Math.floor(lo - pad)), Math.min(size, Math.ceil(hi + pad))];
    };
    const [left, right] = range('x', width),
      [top, bottom] = range('y', height);
    for (let y = top; y < bottom; y++)
      for (let x = left; x < right; x++) {
        const i = y * width + x;
        if (rgba[i * 4] < 128 || !distance[i]) continue;
        const p = projectPoint(invH, (x + 0.5) / width, (y + 0.5) / height);
        const d = Math.max(0, -p.x, -p.y, p.x - 1, p.y - 1);
        const cost = Math.ceil(d * 1200);
        if (d < margin && cost < distance[i]) {
          labels[i] = j + 1;
          distance[i] = cost;
        }
      }
  }
  return labels;
}

/**
 * Measure the silhouette in rectified coordinates. Sample from the outside in.
 * Ignore edges cut by the camera and deep intrusions (occluders). A missing
 * sample retains the underlying projection instead of fitting to the obstruction.
 */
function edgeProfile(pixel: (u: number, v: number) => number, vertical: boolean, far: boolean) {
  const distances: number[] = [];
  for (let i = 0; i < GRID; i++) {
    const t = clamp(i / N, 0.012, 0.988);
    let distance = 0,
      previous = -2;
    for (let j = -56; j <= 40; j++) {
      const s = far ? 1 - j / 320 : j / 320;
      const value = vertical ? pixel(s, t) : pixel(t, s);
      if (value >= 0) {
        if (previous === -1 && j < 40) distance = (j - 0.5) / 320;
        break;
      }
      previous = value;
    }
    distances.push(distance);
  }
  return distances.map((d, i) => {
    const local = median(distances.slice(Math.max(0, i - 2), i + 3));
    return Math.abs(d - local) > 0.018 ? local : (local + d) * 0.5;
  });
}

/** Integrate distance along the material, keeping both page boundaries anchored. */
function arcLengths(weights: number[]) {
  const lengths = [0];
  for (let i = 1; i < GRID; i++) lengths.push(lengths[i - 1] + (weights[i - 1] + weights[i]) * 0.5);
  return lengths.map((v, i) => v / lengths[N] - i / N);
}

function fitMesh(
  patch: Patch,
  index: number,
  labels: Uint8Array,
  width: number,
  height: number,
  normals?: Uint8Array,
  depth?: Uint8Array
) {
  const pixel = (u: number, v: number) => {
    const p = projectPoint(patch.h, u, v);
    if (!(p.x >= 0 && p.x < 1 && p.y >= 0 && p.y < 1)) return -2; // off-camera, no measured contour
    const i = Math.floor(p.y * height) * width + Math.floor(p.x * width);
    return labels[i] === index + 1 ? i : -1;
  };
  const left = edgeProfile(pixel, true, false),
    right = edgeProfile(pixel, true, true);
  const top = edgeProfile(pixel, false, false),
    bottom = edgeProfile(pixel, false, true);
  const mesh = new Array<number>(GRID * GRID * 2).fill(0);
  const cylinder = patch.hint.shape === 'cylinder';
  // First remove the projected contour. Each edge has an independent profile.
  for (let y = 0; y < GRID; y++)
    for (let x = 0; x < GRID; x++) {
      const k = (y * GRID + x) * 2;
      const u = (x / N - left[y]) / (1 - left[y] - right[y]);
      const v = (y / N - top[x]) / (1 - top[x] - bottom[x]);
      mesh[k] = (cylinder ? 0.5 + Math.asin(clamp(2 * u - 1, -1, 1)) / Math.PI : u) - x / N;
      mesh[k + 1] = v - y / N;
    }
  if (normals || depth) {
    for (const vertical of [false, true]) {
      for (let line = 0; line < GRID; line++) {
        const ids = Array.from({ length: GRID }, (_, i) =>
          vertical ? pixel(line / N, i / N) : pixel(i / N, line / N)
        );
        const a = projectPoint(patch.h, vertical ? line / N : 0, vertical ? 0 : line / N);
        const b = projectPoint(patch.h, vertical ? line / N : 1, vertical ? 1 : line / N);
        const dx = (b.x - a.x) * width,
          dy = (b.y - a.y) * height,
          len = Math.max(1, Math.hypot(dx, dy));
        const slopes = ids.map((id, i) => {
          if (id < 0 || !normals) return 0;
          const k = id * 4,
            nx = normals[k] / 127.5 - 1,
            ny = normals[k + 1] / 127.5 - 1;
          return (nx * dx - ny * dy) / len / Math.max(0.25, normals[k + 2] / 127.5 - 1);
        });
        const gradients = ids.map((id, i) => {
          const prev = ids[Math.max(0, i - 1)],
            next = ids[Math.min(N, i + 1)];
          if (!depth || id < 0 || prev < 0 || next < 0) return 0;
          const dz = (depth[4 * next] - depth[4 * prev]) / 255;
          return Math.abs(dz) > 0.18 ? 0 : dz * N * 0.5;
        });
        const baseline = median(slopes.filter((_, i) => ids[i] >= 0));
        const tilt = median(gradients.filter((_, i) => ids[i] >= 0));
        const arc = arcLengths(
          slopes.map((s, i) => {
            if (ids[i] < 0) return 1;
            const n = clamp(s - baseline, -2, 2),
              d = clamp(gradients[i] - tilt, -2, 2);
            // The two independent distance estimates have different unknown scales.
            return Math.sqrt(1 + (normals && depth ? 0.74 * n * n + 0.26 * d * d : n * n + d * d));
          })
        );
        for (let i = 1; i < N; i++) {
          const pos = vertical ? i * GRID + line : line * GRID + i;
          mesh[pos * 2 + Number(vertical)] += arc[i] * (cylinder ? 0.25 : 1);
        }
      }
    }
  }
  // Smooth across adjacent scanlines, preserving the along-fold distance.
  return mesh.map((d, k) => {
    const stride = k % 2 ? 2 : GRID * 2;
    const n = k % 2 ? (k >> 1) % GRID : Math.floor(k / (2 * GRID));
    const value = n === 0 || n === N ? d : (mesh[k - stride] + 2 * d + mesh[k + stride]) / 4;
    return Math.round(value * 1e6) / 1e6;
  });
}

function estimatedAspect(p: Patch, width: number, height: number) {
  if (p.hint.aspect && Number.isFinite(p.hint.aspect) && p.hint.aspect > 0) return p.hint.aspect;
  const length = (a: Point2D, b: Point2D) => Math.hypot((b.x - a.x) * width, (b.y - a.y) * height);
  const [a, b, c, d] = p.corners;
  return (length(a, b) + length(d, c)) / Math.max(1, length(a, d) + length(b, c));
}

export function buildPlacementSurface(
  { labels, patches }: PlacementMasks,
  width: number,
  height: number,
  normals?: Uint8Array,
  depth?: Uint8Array
): MockupSurface {
  const areas = patches.map(() => 0);
  const bounds: Bounds[] = patches.map(() => [width, height, 0, 0]);
  let area = 0;
  for (let i = 0; i < labels.length; i++) {
    const id = labels[i] - 1;
    if (id < 0) continue;
    const x = i % width,
      y = Math.floor(i / width),
      b = bounds[id];
    b[0] = Math.min(b[0], x);
    b[1] = Math.min(b[1], y);
    b[2] = Math.max(b[2], x + 1);
    b[3] = Math.max(b[3], y + 1);
    areas[id]++;
    area++;
  }
  if (areas.some((a) => a < 16))
    throw new Error('Could not isolate each visible print area. Try a view with clearer edges.');
  const placements: ArtworkPlacement[] = patches.map((patch, i) => {
    const b = bounds[i];
    return {
      region: i,
      object: patch.hint.object,
      shape: patch.hint.shape,
      corners: patch.corners,
      originalCorners: patch.corners,
      invHomography: patch.invH,
      bbox: [b[0] / width, b[1] / height, b[2] / width, b[3] / height],
      mesh: patch.hint.shape === 'plane' ? undefined : fitMesh(patch, i, labels, width, height, normals, depth),
    };
  });
  const first = placements[0];
  const byObject = new Map<number, number>();
  placements.forEach((p, i) => {
    const prior = byObject.get(p.object);
    if (prior == null || areas[i] > areas[prior]) byObject.set(p.object, i);
  });
  const aspect = median([...byObject.values()].map((i) => estimatedAspect(patches[i], width, height)));
  return {
    id: 1,
    artworkKey: 'primary',
    label: '01',
    placements,
    areaRatio: area / (width * height),
    corners: first.corners,
    originalCorners: first.originalCorners,
    invHomography: first.invHomography,
    bbox: [
      Math.min(...bounds.map((b) => b[0])) / width,
      Math.min(...bounds.map((b) => b[1])) / height,
      Math.max(...bounds.map((b) => b[2])) / width,
      Math.max(...bounds.map((b) => b[3])) / height,
    ],
    aspectRatio: clamp(aspect, 0.25, 4),
    elements: [],
    media: null,
    transform: { offsetX: 0, offsetY: 0, scale: 1, rotation: 0, fitMode: 'cover', bgColor: '#ffffff' },
  };
}

/** The opacity byte always comes straight from the source map. RGB only
 * carries the artboard index, which can differ from the model's ID order. */
export function packPlacementMask(labels: Uint8Array, alpha: Uint8Array, order?: Uint8Array) {
  const rgba = new Uint8Array(labels.length * 4);
  for (let i = 0; i < labels.length; i++) {
    if (!alpha[i]) continue;
    const label = order ? order[labels[i]] : labels[i];
    if (!label) throw new Error('The AI mask contains pixels with no matching surface.');
    rgba[i * 4] = 40;
    rgba[i * 4 + 1] = label * LABEL_STEP;
    rgba[i * 4 + 3] = alpha[i];
  }
  return rgba;
}

/** Fit four independent lines in rectified space. Short sides, occlusions and
 * curved corners lacking consistent support keep the original camera estimate. */
export function measurePlane(patch: Patch, id: number, labels: Uint8Array, w: number, h: number) {
  const sides = Array.from({ length: 4 }, () => [] as { x: number; y: number }[]);
  for (let i = 0; i < 96; i++) {
    const t = 0.1 + (0.8 * i) / 95;
    for (let edge = 0; edge < 4; edge++) {
      let prev = false;
      for (let j = -96; j <= 96; j++) {
        const d = j / 1024,
          s = edge % 2 ? 1 - d : d;
        const p = projectPoint(patch.h, edge < 2 ? s : t, edge < 2 ? t : s);
        const valid = p.x >= 0 && p.y >= 0 && p.x < 1 && p.y < 1;
        if (valid && labels[Math.floor(p.y * h) * w + Math.floor(p.x * w)] === id) {
          if (prev) sides[edge].push({ x: t, y: d - 0.5 / 1024 });
          break;
        }
        prev = valid;
      }
    }
  }
  const lines = sides.map((points, side) => {
    const offset = side % 2,
      sign = offset ? -1 : 1;
    let a = 0,
      b = median(points.map((p) => p.y));
    for (const tolerance of [0.05, 0.018, 0.006]) {
      points = points.filter((p) => Math.abs(p.y - a * p.x - b) < tolerance);
      if (points.length < 46) return [0, offset];
      const x = points.reduce((v, p) => v + p.x, 0) / points.length,
        y = points.reduce((v, p) => v + p.y, 0) / points.length;
      a = points.reduce((v, p) => v + (p.x - x) * (p.y - y), 0) / points.reduce((v, p) => v + (p.x - x) ** 2, 0);
      b = y - a * x;
    }
    if (Math.max(Math.abs(b), Math.abs(a + b)) > 0.09) return [0, offset];
    return [sign * a, offset + sign * b];
  });
  return [
    [0, 2],
    [1, 2],
    [1, 3],
    [0, 3],
  ].map(([x, y]) => {
    const [a, b] = lines[x],
      [c, d] = lines[y],
      u = (a * d + b) / (1 - a * c);
    return projectPoint(patch.h, u, c * u + d);
  }) as Patch['corners'];
}
