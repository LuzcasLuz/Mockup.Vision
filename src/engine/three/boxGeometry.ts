import { boardAspect } from '../placements';
import type { MockupSurface, Point2D } from '../../types/mockup';

// BoxGeometry material order. Each vertex encodes the signs of X, Y and Z
// in bits 2, 1 and 0. Corners run clockwise from the unrotated top left.
const faces = [
  [7, 6, 4, 5], [2, 3, 1, 0], [2, 6, 7, 3],
  [1, 5, 4, 0], [3, 7, 5, 1], [6, 2, 0, 4],
];
const roles = ['right', 'left', 'top', 'bottom', 'front', 'back'];
const legacySlots = [2, 4, 0, 1];

export function boxSlot(surface: MockupSurface, index: number) {
  return surface.role ? roles.indexOf(surface.role) : legacySlots[index];
}

export function turnUv(u: number, v: number, turns: number) {
  switch (turns & 3) {
    case 1: return [1 - v, u];
    case 2: return [1 - u, 1 - v];
    case 3: return [v, 1 - u];
    default: return [u, v];
  }
}

type Observation = Point2D & { vertex: number };
type Pose = {
  width: number; height: number; depth: number;
  yaw: number; pitch: number; roll: number;
  distance: number; shiftX: number; shiftY: number;
};
export type BoxFit = Pose & { turns: number[]; measured: boolean };

// Project a rigid cuboid through one camera. Lengths and camera translations
// are in units of the image span at the box center. k=0 is orthographic.
function residuals(points: Observation[], params: number[]) {
  const [w,h,d,yaw,pitch,roll,k,tx,ty] = params;
  const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
  const cr = Math.cos(roll), sr = Math.sin(roll);
  const result = [];
  for (const { vertex, x, y } of points) {
    const X = vertex & 4 ? w/2 : -w/2, Y = vertex & 2 ? h/2 : -h/2, Z = vertex & 1 ? d/2 : -d/2;
    const horizontal = cy*X - sy*Z, forward = sy*X + cy*Z;
    const vertical = sp*forward - cp*Y, depth = cp*forward + sp*Y;
    const divisor = 1 - k*depth;
    if (divisor < .25) return [];
    result.push((tx + cr*horizontal - sr*vertical) / divisor - x,
      (ty + sr*horizontal + cr*vertical) / divisor - y);
  }
  return result;
}

const dot = (a: number[], b: number[]) => a.reduce((s, v, i) => s + v*b[i], 0);

// The damped normal equations are positive definite. Fit all visible
// corners jointly so that each physical edge has exactly one length.
function fitPose(points: Observation[], initial: number[]) {
  let p = initial, r = residuals(points, p), damping = .001;
  let error = dot(r, r);
  for (let step = 0; step < 30 && error > 1e-12; step++) {
    const jacobian = p.map((_, j) => {
      const q = p.slice();
      q[j] += 1e-6;
      return residuals(points, q).map((v, i) => (v-r[i])*1e6);
    });
    if (jacobian.some(column => column.length !== r.length)) break;
    const matrix = jacobian.map((a, i) => [
      ...jacobian.map((b,j) => dot(a,b) + (i === j ? damping : 0)), -dot(a,r),
    ]);
    for (let i = 0; i < matrix.length; i++) {
      const pivot = matrix[i][i];
      for (let j = i; j <= p.length; j++) matrix[i][j] /= pivot;
      for (let row = 0; row < matrix.length; row++) {
        if (row === i) continue;
        const factor = matrix[row][i];
        for (let j = i; j <= p.length; j++) matrix[row][j] -= factor*matrix[i][j];
      }
    }
    const next = p.map((v,i) => v + matrix[i][p.length]);
    next[6] = Math.max(0, next[6]);
    const candidate = residuals(points, next);
    const cost = dot(candidate, candidate);
    if (!candidate.length || cost >= error || next.slice(0,3).some(v => v <= 0)) {
      damping *= 8;
      continue;
    }
    p = next;
    r = candidate;
    error = cost;
    damping = Math.max(1e-8, damping / 3);
  }
  const [width,height,depth,yaw,pitch,roll,k,shiftX,shiftY] = p;
  const longest = Math.max(width,height,depth);
  if (!Number.isFinite(error) || Math.sqrt(error / points.length) > .035 ||
      Math.min(width,height,depth) < longest / 10 || Math.abs(yaw) >= Math.PI/2 ||
      pitch <= 0 || pitch >= Math.PI/2) return;
  return { width,height,depth,yaw,pitch,roll,distance: 1 / Math.max(.005,k),shiftX,shiftY };
}

export function fitBox(surfaces: MockupSurface[], imageWidth: number, imageHeight: number): BoxFit {
  const slots = surfaces.map(boxSlot);
  const front = slots.indexOf(4), top = slots.indexOf(2), side = slots.includes(0) ? slots.indexOf(0) : slots.indexOf(1);
  const sign = slots[side] === 1 ? -1 : 1;
  const turns = surfaces.map(() => 0);
  let width = boardAspect(surfaces[front]?.aspectRatio);
  let depth = boardAspect(surfaces[side]?.aspectRatio || width / boardAspect(surfaces[top]?.aspectRatio));
  const fallback = () => ({
    width, height: 1, depth, yaw: sign * (side === -1 ? .1 : .7), pitch: top === -1 ? .1 : .45,
    roll: 0, distance: Math.hypot(width,1,depth)*2.8, shiftX: 0, shiftY: 0, measured: false, turns,
  });
  if (front < 0 || top < 0 || side < 0 || surfaces.length !== 3 || !imageWidth || !imageHeight) return fallback();
  if (surfaces.some(s => s.placements?.some(p => p.shape !== 'plane' ||
    p.object !== surfaces[0].placements?.[0]?.object))) return fallback();
  if (surfaces.some(s => (s.originalCorners ?? s.corners)?.length !== 4 ||
    (s.originalCorners ?? s.corners).some(p => !p || !Number.isFinite(p.x) || !Number.isFinite(p.y)))) return fallback();
  const quads = surfaces.map(s => (s.originalCorners ?? s.corners).map(p => ({
    x: (p.x - .5) * imageWidth, y: (p.y - .5) * imageHeight,
  })));
  const xs = quads.flat().map(p => p.x), ys = quads.flat().map(p => p.y);
  const span = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
  if (!Number.isFinite(span) || span < 12) return fallback();

  // Reading direction is independent of the camera. Match all shared
  // endpoints before estimating the camera, including a rotated lid.
  let best = Infinity, points: Observation[] = [];
  for (let code = 0; code < 64; code++) {
    const observed: Observation[] = [];
    let error = 0;
    for (let i = 0; i < 3; i++) {
      const turn = (code >> (2*i)) & 3;
      for (let j = 0; j < 4; j++) {
        const vertex = faces[slots[i]][j], p = quads[i][(j+turn)%4];
        const x = p.x/span, y = p.y/span;
        for (const other of observed) if (other.vertex === vertex)
          error += (x-other.x)**2 + (y-other.y)**2;
        observed.push({ vertex, x, y });
      }
    }
    if (error >= best) continue;
    best = error;
    points = observed;
    for (let i = 0; i < 3; i++) turns[i] = (code >> (2*i)) & 3;
  }
  if (best > .035) { turns.fill(0); return fallback(); }
  if (turns[front] % 2) width = 1/width;
  if (turns[side] % 2) depth = 1/depth;
  const a = points[4*front], b = points[4*front+3];
  const roll = Math.atan2(a.x-b.x, b.y-a.y);
  const tx = (Math.max(...xs)+Math.min(...xs))/(2*span), ty = (Math.max(...ys)+Math.min(...ys))/(2*span);
  const pose = fitPose(points, [.75,.55,.55,sign*.65,.45,roll,.1,tx,ty]);
  if (!pose || pose.yaw*sign <= 0) return fallback();
  return { ...pose, turns, measured: true };
}

export function calibrateBox(surfaces: MockupSurface[], width: number, height: number) {
  if (surfaces.length !== 3) return surfaces;
  const fit = fitBox(surfaces, width, height);
  if (!fit.measured) return surfaces;
  return surfaces.map((s,i) => {
    const slot = boxSlot(s,i);
    const ratio = slot === 2 ? fit.width/fit.depth : (slot === 4 ? fit.width : fit.depth)/fit.height;
    const aspectRatio = fit.turns[i] % 2 ? 1/ratio : ratio;
    if (Math.abs(aspectRatio - s.aspectRatio) < 1e-6 && s.boxTurn === fit.turns[i]) return s;
    return { ...s, aspectRatio, boxTurn: fit.turns[i], elements: refitArtwork(s, aspectRatio) };
  });
}

// Preserve each element's zoom relative to cover and its normalized anchor.
export function refitArtwork(source: MockupSurface, aspectRatio: number) {
  const original = boardAspect(source.aspectRatio);
  if (Math.abs(aspectRatio - original) < 1e-6) return source.elements;
  return source.elements.map(el => {
    const media = el.media.width / Math.max(1, el.media.height);
    if (!Number.isFinite(media) || media <= 0) return el;
    return {
      ...el,
      width: el.width * Math.max(1, media / aspectRatio) / Math.max(1, media / original),
      height: el.height * Math.max(1, aspectRatio / media) / Math.max(1, original / media),
    };
  });
}
