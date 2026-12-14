import { boardAspect } from './placements';
import type { ArtworkPlacement, MockupScene, MockupSurface } from '../types/mockup';
import { warpUv, unwarpUv, projectPoint as transform } from './placements';
import type { CanvasPoint } from './canvasInteraction';
import { FILM_LENS, getFilmStrength } from './gpu/FilmSimulation';

type Field = NonNullable<MockupScene['layers']['uvField']>;
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

/** The framebuffer shows a cropped, lens-corrected part of the master photograph. */
export function photoView(width: number, height: number, rect: number[], film: number) {
  const amount = getFilmStrength(film);
  const scale = 1 + FILM_LENS.overscan * amount;
  const k = 4 * FILM_LENS.barrel * amount / Math.max(width, height) ** 2;
  const [left, top, w, h] = rect;
  function toMaster(x: number, y: number) {
    const dx = x - width / 2, dy = y - height / 2;
    const factor = (1 + k * (dx * dx + dy * dy)) / scale;
    return { x: left + (.5 + dx * factor / width) * w, y: top + (.5 + dy * factor / height) * h };
  }
  function toFrame({ x, y }: CanvasPoint) {
    const dx = ((x - left) / w - .5) * width, dy = ((y - top) / h - .5) * height;
    const r = k * (dx * dx + dy * dy);
    // Invert f + r f³ = scale, including for handles outside the frame.
    let f = 1;
    for (let i = 0; i < 3; ++i) f -= (f + r * f ** 3 - scale) / (1 + 3 * r * f * f);
    return { x: width / 2 + dx * f, y: height / 2 + dy * f };
  }
  return { toMaster, toFrame };
}

/** Projective coordinates divide by w, so the adjugate alone gives the inverse. */
function inverse([a, b, c, d, e, f, g, h, i]: number[]) {
  return [e*i-f*h, c*h-b*i, b*f-c*e, f*g-d*i, a*i-c*g, c*d-a*f, d*h-e*g, b*g-a*h, a*e-b*d];
}

/** Sample the same RG32F texel centers and linear filtering as computeSurfaceUv in WebGL. */
function sample({ width, height, data }: Field, x: number, y: number) {
  const px = clamp(x * width - .5, 0, width - 1), py = clamp(y * height - .5, 0, height - 1);
  const ix = Math.floor(px), iy = Math.floor(py), tx = px - ix, ty = py - iy;
  const a = (iy * width + ix) * 2, b = a + (ix < width - 1 ? 2 : 0);
  const stride = iy < height - 1 ? width * 2 : 0;
  const channel = (n: number) =>
    (data[a + n] * (1 - tx) + data[b + n] * tx) * (1 - ty) +
    (data[a + stride + n] * (1 - tx) + data[b + stride + n] * tx) * ty;
  return { x: channel(0), y: channel(1) };
}

function warp(scene: MockupScene, surface: MockupSurface, field: Field) {
  const cylinder = scene.geometryMode === 'cylindrical';
  const { wrapOffsetU, wrapSpan, displacementStrength } = scene.compositing;
  const span = Math.max(.25, wrapSpan);
  const [x0, y0, x1, y1] = surface.bbox;
  const w = Math.max(.001, x1 - x0), h = Math.max(.001, y1 - y0);

  function toUV(x: number, y: number) {
    const uv = sample(field, x, y);
    // Continue past the texture boundary so a drag can return from outside the photo.
    uv.x += (x - clamp(x, 0, 1)) / w;
    uv.y += (y - clamp(y, 0, 1)) / h;
    if (cylinder) {
      const overhang = (clamp(x, 0, 1) - clamp(x, x0, x1)) / w;
      return { x: .5 + (uv.x + overhang - .5) / span + wrapOffsetU, y: uv.y };
    }
    const u = (x - x0) / w, v = (y - y0) / h;
    return { x: u + (uv.x - u) * displacementStrength, y: v + (uv.y - v) * displacementStrength };
  }

  // The field stores only photo → art. Invert locally for the handles and outline,
  // keeping the best estimate on folds where more than one texel can match.
  function toMaster(u: number, v: number) {
    const t = (u - .5 - wrapOffsetU) * span;
    let x = x0 + w * (cylinder ? .5 + .5 * Math.sin(Math.PI * clamp(t, -.5, .5)) : u);
    let y = y0 + h * v;
    const step = 2 / Math.max(field.width, field.height);
    let best = { x, y }, error = Infinity;
    for (let i = 0; i < 7; i++) {
      const p = toUV(x, y), du = u - p.x, dv = v - p.y;
      const residual = du * du + dv * dv;
      if (residual < error) { best = { x, y }; error = residual; }
      if (error < 1e-9) break;
      const px = toUV(x + step, y), py = toUV(x, y + step);
      const a = px.x - p.x, b = py.x - p.x, c = px.y - p.y, d = py.y - p.y;
      const det = a * d - b * c;
      if (Math.abs(det) < 1e-12) {
        // At the silhouette the cylinder's U channel saturates. Continue along
        // the tangent and still solve V, otherwise the outline jumps to a flat edge.
        x += du * w * (cylinder ? span : 1);
        y += dv * h;
        continue;
      }
      x += clamp(step * (d * du - b * dv) / det, -w, w);
      y += clamp(step * (a * dv - c * du) / det, -h, h);
    }
    return best;
  }
  return { toUV, toMaster };
}

export function artworkProjection(scene: MockupScene, surface: MockupSurface, view: ReturnType<typeof photoView>, placementIndex = 0) {
  const placement = surface.placements?.[placementIndex];
  const field = !placement && scene.layers.uvField;
  const curved = field && (scene.geometryMode === 'irregular' || scene.geometryMode === 'cylindrical')
    ? warp(scene, surface, field) : null;
  const inv = placement?.invHomography ?? surface.invHomography;
  const matrix = inverse(inv);
  const aspect = boardAspect(surface.aspectRatio);
  const toUV = ({ x, y }: CanvasPoint) => {
    if (curved) return curved.toUV(x, y);
    const uv = transform(inv, x, y);
    return placement ? warpUv(placement, scene.compositing, uv.x, uv.y) : uv;
  };
  const project = (u: number, v: number) => {
    if (curved) return view.toFrame(curved.toMaster(u, v));
    const q = placement ? unwarpUv(placement, scene.compositing, u, v) : { x: u, y: v };
    return view.toFrame(transform(matrix, q.x, q.y));
  };
  function boardSize() {
    const a = project(0, .5), b = project(1, .5);
    const width = Math.max(60, Math.hypot(a.x - b.x, a.y - b.y));
    return { x: width, y: width / aspect };
  }
  const shape: ArtworkPlacement['shape'] = placement?.mesh ? placement.shape
    : !curved ? 'plane' : scene.geometryMode === 'cylindrical' ? 'cylinder' : 'fold';
  return { aspect, toUV, project, boardSize, shape };
}
