import type { ArtworkPlacement, SurfaceMaterial } from '../../types/mockup';
import { clamp, MAX_PLACEMENTS } from '../placements';
import { wasmEngine } from '../wasm/client';
import type { PlacementHint, StructuralAnalysis } from './prompts';

type Quad = ArtworkPlacement['corners'];
export interface PlacementMasks {
  labels: Uint8Array;
  blocked?: Uint8Array;
  patches: Array<{ hint: PlacementHint; corners: Quad; h: number[]; invH: number[] }>;
}
const materials: SurfaceMaterial[] = [
  'glass_screen',
  'matte_paper',
  'kraft_cardboard',
  'ceramic',
  'fabric',
  'metallic',
];
const token = (s: unknown) =>
  typeof s === 'string'
    ? s
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .slice(0, 32)
    : '';

export function quad(points?: number[][]): Quad | null {
  if (
    !Array.isArray(points) ||
    points.length !== 4 ||
    !points.every(
      (p) => Array.isArray(p) && p.length === 2 && p.every((v) => Number.isFinite(v) && v >= -3000 && v <= 4000)
    )
  )
    return null;
  const q = points.map(([x, y]) => ({ x: x / 1000, y: y / 1000 })) as Quad;
  for (let i = 0; i < 4; i++) {
    const a = q[i],
      b = q[(i + 1) % 4],
      c = q[(i + 2) % 4];
    if ((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x) < 1e-5) return null;
  }
  return q;
}

/** Whitelist model output before saving or reusing it in map requests. */
export function normalizeAnalysis(a: StructuralAnalysis): StructuralAnalysis {
  const count = a?.placements?.length ?? 0;
  if (count > MAX_PLACEMENTS)
    throw new Error('Too many printable areas. Use up to ' + MAX_PLACEMENTS + ' regions.');
  if (
    !Array.isArray(a?.placements) ||
    !count ||
    (a.surfaceCount && Number(a.surfaceCount) !== count) ||
    !materials.includes(a.material)
  )
    throw new Error('Incomplete product analysis. Retry to identify every printable surface.');
  const placements: PlacementHint[] = a.placements.map((h, i) => {
    if (
      !h ||
      !quad(h.corners) ||
      !Number.isInteger(h.object) ||
      h.object < 1 ||
      !['fold', 'plane', 'cylinder'].includes(h.shape) ||
      typeof h.description !== 'string'
    )
      throw new Error('Could not locate printable area ' + (i + 1) + '. Try a clearer angle.');
    let role = token(h.role);
    const product = token(h.product) || 'product';
    const desc = (role + ' ' + h.description).toLowerCase();
    if (role !== 'page-left' && role !== 'page-right' && /page|spread/.test(desc) && /left|right/.test(desc))
      role = /left/.test(desc) ? 'page-left' : 'page-right';
    const page = /^page-(left|right)$/.test(role);
    const material =
      role === 'screen' ? 'glass_screen' : materials.includes(h.material!) ? h.material! : a.material;
    const point =
      Array.isArray(h.point) &&
      h.point.length === 2 &&
      h.point.every((n) => Number.isFinite(n) && n >= 0 && n <= 1000)
        ? h.point
        : undefined;
    return {
      object: h.object,
      product,
      role: role || (count === 1 ? 'primary' : 'area-' + (i + 1)),
      material,
      shape: page || material === 'fabric' ? 'fold' : role === 'screen' ? 'plane' : h.shape,
      description: h.description.slice(0, 240),
      corners: h.corners,
      point,
      aspect: Number.isFinite(h.aspect) && h.aspect! > 0 ? clamp(h.aspect!, 0.25, 4) : undefined,
      copyOf: Number.isInteger(h.copyOf) && h.copyOf! > 0 && h.copyOf! <= i ? h.copyOf : 0,
    };
  });
  for (const h of placements)
    if (h.copyOf) {
      const prior = placements[h.copyOf - 1];
      if (
        prior.object === h.object ||
        prior.product !== h.product ||
        prior.role !== h.role ||
        prior.shape !== h.shape ||
        prior.material !== h.material
      )
        h.copyOf = 0;
    }
  const objects = new Set(placements.map((h) => h.object));
  const rigid = a.geometryMode === 'multi_face_3d' && placements.every((h) => h.shape === 'plane');
  const faces = placements.map((h) => h.description);
  return {
    geometryMode: placements.some((h) => h.shape === 'fold')
      ? 'irregular'
      : placements.some((h) => h.shape === 'cylinder')
        ? 'cylindrical'
        : rigid
          ? 'multi_face_3d'
          : 'planar_single',
    material: a.material,
    placements,
    faces,
    surfaceCount: count,
    objectCount: objects.size,
    surfacesDescription: faces.join(', '),
    objectDescription:
      typeof a.objectDescription === 'string' ? a.objectDescription.slice(0, 800) : faces.join(', '),
    hasSpecularGlare: a.hasSpecularGlare === true,
    occluders: typeof a.occluders === 'string' ? a.occluders.slice(0, 400) : 'none',
    recommendedName: 'studio-mockup',
  };
}

export function artworkGroups(hints: PlacementHint[]) {
  const roots: number[] = [];
  const groups = new Map<number, number[]>();
  hints.forEach((h, i) => {
    const root = h.copyOf ? roots[h.copyOf - 1] : i;
    roots.push(root);
    const group = groups.get(root) ?? [];
    group.push(i);
    groups.set(root, group);
  });
  const rank = ['top', 'front', 'right', 'left', 'back', 'bottom', 'page-left', 'page-right'];
  return [...groups.values()].sort((a, b) => {
    const p = hints[a[0]],
      q = hints[b[0]];
    const x = rank.indexOf(p.role!),
      y = rank.indexOf(q.role!);
    return p.object - q.object || (x < 0 ? 10 : x) - (y < 0 ? 10 : y);
  });
}

export async function solvePatches(hints: PlacementHint[]): Promise<PlacementMasks['patches']> {
  const quads = hints.map((h) => quad(h.corners)!);
  // Nearby estimates of both spine endpoints should resolve to one location.
  hints.forEach((p, i) => {
    if (p.role !== 'page-left') return;
    const j = hints.findIndex((q) => q.object === p.object && q.role === 'page-right');
    if (j < 0) return;
    for (const [left, right] of [
      [1, 0],
      [2, 3],
    ]) {
      const a = quads[i][left],
        b = quads[j][right];
      if (Math.hypot(a.x - b.x, a.y - b.y) < 0.035)
        quads[i][left] = quads[j][right] = { x: (a.x + b.x) * 0.5, y: (a.y + b.y) * 0.5 };
    }
  });
  return Promise.all(
    hints.map(async (hint, i) => {
      const corners = quads[i];
      return { hint, corners, ...(await wasmEngine.solveHomography(corners)) };
    })
  );
}

/** Keep original region indices while grouping print areas into boards.
 * The render mask is packed in final board order after spread layout. */
export async function splitArtboards(
  base: import('../../types/mockup').MockupSurface,
  patches: PlacementMasks['patches'],
  labels: Uint8Array,
  w: number,
  h: number
) {
  const { measurePlane } = await import('./placementGeometry');
  const used = new Map<string, number>();
  const sizes = new Uint32Array(patches.length + 1);
  for (let i = 0; i < labels.length; i++) sizes[labels[i]]++;
  const groups = artworkGroups(patches.map((p) => p.hint));
  const boards = [];
  for (const ids of groups) {
    const hint = patches[ids[0]].hint;
    const projections: ArtworkPlacement[] = [];
    for (const i of ids) {
      const p = base.placements![i];
      if (p.shape === 'plane') {
        const corners = measurePlane(patches[i], i + 1, labels, w, h);
        const { invH } = await wasmEngine.solveHomography(corners);
        p.corners = p.originalCorners = corners;
        p.invHomography = invH;
      }
      projections.push(p);
    }
    const first = projections[0],
      key = hint.product + '-' + hint.role,
      seq = (used.get(key) ?? 0) + 1;
    used.set(key, seq);
    const [a, b, c, d] = first.corners;
    const length = (p: typeof a, q: typeof b) => Math.hypot((p.x - q.x) * w, (p.y - q.y) * h);
    const aspect = hint.aspect ?? (length(a, b) + length(d, c)) / Math.max(1, length(a, d) + length(b, c));
    boards.push({
      ...base,
      id: boards.length + 1,
      label: String(boards.length + 1).padStart(2, '0'),
      role: hint.role,
      material: hint.material,
      artworkKey: key + (seq === 1 ? '' : '-' + seq),
      corners: first.corners,
      originalCorners: first.originalCorners,
      invHomography: first.invHomography,
      placements: projections,
      aspectRatio: clamp(aspect, 0.25, 4),
      elements: [],
      areaRatio: ids.reduce((a, i) => a + sizes[i + 1], 0) / (w * h),
      bbox: [0, 1, 2, 3].map((k) =>
        (k < 2 ? Math.min : Math.max)(...projections.map((p) => p.bbox[k]))
      ) as ArtworkPlacement['bbox'],
    });
  }
  return boards;
}
