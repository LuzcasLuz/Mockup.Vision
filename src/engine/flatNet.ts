import { boardAspect } from './placements';
import { designTokens } from '../design/tokens';
import { renderSurfaceElementsToCanvas } from './gpu/SurfaceCompositor';
import type { MockupSurface } from '../types/mockup';
export interface NetFace {
  id: number;
  x: number;
  y: number;
  width: number;
  height: number;
}
export function computeFlatNet(surfaces: MockupSurface[], maxWidth: number, maxHeight: number) {
  const front = surfaces[1] ?? surfaces[0];
  if (!front) return { width: 1, height: 1, faces: [] as NetFace[] };
  if (!hasBoxLayout(surfaces)) {
    const total = surfaces.reduce((w, s) => w + s.aspectRatio, 0);
    const height = Math.min(maxHeight, maxWidth / total);
    let x = 0;
    const faces = surfaces.map((s) => {
      const face = { id: s.id, x, y: 0, width: s.aspectRatio * height, height };
      x += face.width;
      return face;
    });
    return { width: x, height, faces };
  }
  const ratio = (s: MockupSurface) => {
    const r = boardAspect(s.aspectRatio);
    return (s.boxTurn ?? 0) % 2 ? 1 / r : r;
  };
  const fw = ratio(front), fh = 1;
  const top = surfaces[0];
  const side = surfaces[2]?.role === 'left' ? undefined : surfaces[2];
  const left = side ? surfaces[3] : surfaces[2];
  const topH = surfaces.length > 1 ? fw / ratio(top) : 0;
  const sideW = side ? ratio(side) : 0;
  const leftW = left ? ratio(left) : 0;
  const rawWidth = leftW + fw + sideW,
    rawHeight = fh + topH;
  const scale = Math.min(maxWidth / rawWidth, maxHeight / rawHeight);
  const faces: NetFace[] = [
    { id: front.id, x: leftW * scale, y: topH * scale, width: fw * scale, height: fh * scale },
  ];
  if (surfaces.length > 1)
    faces.push({ id: top.id, x: leftW * scale, y: 0, width: fw * scale, height: topH * scale });
  if (side)
    faces.push({
      id: side.id,
      x: (leftW + fw) * scale,
      y: topH * scale,
      width: sideW * scale,
      height: fh * scale,
    });
  if (left) faces.push({ id: left.id, x: 0, y: topH * scale, width: leftW * scale, height: fh * scale });
  return { width: rawWidth * scale, height: rawHeight * scale, faces };
}
export async function exportFlatNet(
  surfaces: MockupSurface[],
  sources: Map<string, TexImageSource>,
  maxDimension = 4096
) {
  const net = computeFlatNet(surfaces, maxDimension, maxDimension);
  const canvas = new OffscreenCanvas(Math.ceil(net.width), Math.ceil(net.height)),
    ctx = canvas.getContext('2d')!;
  for (const face of net.faces) {
    const surface = surfaces.find((s) => s.id === face.id)!;
    const artwork = new OffscreenCanvas(64, 64);
    renderSurfaceElementsToCanvas(artwork, surface, sources, Math.ceil(Math.max(face.width, face.height)));
    ctx.fillStyle = '#fff';
    ctx.fillRect(face.x, face.y, face.width, face.height);
    const turn = surface.boxTurn ?? 0;
    const [w, h] = turn % 2 ? [face.height, face.width] : [face.width, face.height];
    ctx.save();
    ctx.translate(face.x + face.width / 2, face.y + face.height / 2);
    ctx.rotate(-turn * Math.PI / 2);
    ctx.drawImage(artwork, -w / 2, -h / 2, w, h);
    ctx.restore();
    if (!surface.elements.length) {
      ctx.fillStyle = '#a3a3a3';
      ctx.font = `350 ${Math.max(24, Math.min(face.width, face.height) * 0.12)}px ${designTokens.font.family}`;
      ctx.fillText(surface.label, face.x + 24, face.y + face.height - 24);
    }
  }
  return canvas.convertToBlob({ type: 'image/png' });
}

export function hasBoxLayout(surfaces: MockupSurface[]) {
  if (!surfaces[0]?.role) return surfaces.length <= 4;
  return (
    surfaces.length <= 4 &&
    surfaces.every(
      (s, i) =>
        (s.role === ['top', 'front', 'right', 'left'][i] ||
          (i === 2 && surfaces.length === 3 && s.role === 'left')) &&
        s.placements?.[0]?.object === surfaces[0].placements?.[0]?.object
    )
  );
}

/** Joining boards does not reorder placement IDs. Re-split artwork crossing
 * the spine into two independently editable crops of the same source media. */
export function pageLayout(surfaces: MockupSurface[], at: number): MockupSurface[] {
  const s = surfaces[at],
    right = surfaces[at + 1];
  if (!s?.placements) return surfaces;
  const next = [...surfaces];
  if (
    s.role === 'page-left' &&
    right?.role === 'page-right' &&
    right.placements &&
    s.placements[0].object === right.placements[0].object
  ) {
    const aspectRatio = s.aspectRatio + right.aspectRatio,
      fraction = s.aspectRatio / aspectRatio;
    if (aspectRatio > 4) return surfaces;
    const placements = [s, right].flatMap((page, i) =>
      page.placements!.map((p) => ({ ...p, interval: (i ? [fraction, 1] : [0, fraction]) as [number, number] }))
    );
    const elements = [s, right].flatMap((page, i) =>
      page.elements.map((el) => {
        const scale = i ? 1 - fraction : fraction;
        return { ...el, width: el.width * scale, x: (i ? fraction : 0) + el.x * scale };
      })
    );
    next.splice(at, 2, {
      ...s,
      role: 'spread',
      artworkKey: s.artworkKey?.replace('page-left', 'spread'),
      aspectRatio,
      placements,
      elements,
      media: elements.at(-1)?.media ?? null,
      areaRatio: s.areaRatio + right.areaRatio,
      bbox: [
        Math.min(s.bbox[0], right.bbox[0]),
        Math.min(s.bbox[1], right.bbox[1]),
        Math.max(s.bbox[2], right.bbox[2]),
        Math.max(s.bbox[3], right.bbox[3]),
      ],
    });
  } else if (s.role === 'spread' && s.placements.every((p) => p.interval)) {
    const pages = ['page-left', 'page-right'].map((role, i): MockupSurface => {
      const placements = s.placements!.filter((p) => Number(p.interval![0] > 0) === i);
      const [start, end] = placements[0].interval!,
        scale = end - start;
      const elements = s.elements
        .filter((el) => {
          const rad = (el.rotation * Math.PI) / 180;
          const dx =
            (Math.abs(Math.cos(rad) * el.width) + Math.abs((Math.sin(rad) * el.height) / s.aspectRatio)) / 2;
          return el.x + dx > start && el.x - dx < end;
        })
        .map((el) => ({
          ...el,
          id: i ? crypto.randomUUID() : el.id,
          width: el.width / scale,
          x: (el.x - start) / scale,
        }));
      const { corners, originalCorners, invHomography } = placements[0];
      return {
        ...s,
        id: s.id + i,
        label: String(s.id + i).padStart(2, '0'),
        role,
        artworkKey: s.artworkKey?.replace('spread', role),
        aspectRatio: s.aspectRatio * scale,
        areaRatio: s.areaRatio * scale,
        elements,
        media: elements.at(-1)?.media ?? null,
        placements: placements.map((p) => ({ ...p, interval: undefined })),
        corners,
        originalCorners,
        invHomography,
        bbox: [0, 1, 2, 3].map((k) =>
          (k < 2 ? Math.min : Math.max)(...placements.map((p) => p.bbox[k]))
        ) as MockupSurface['bbox'],
      };
    });
    next.splice(at, 1, ...pages);
  } else return surfaces;
  return next;
}
