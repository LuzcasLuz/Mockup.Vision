import { Icon } from '../Icons';
import React from 'react';
import { designTokens } from '../../design/tokens';
import { canvasElementCorners, type CanvasPoint, type ElementHandle, type SnapGuides } from '../../engine/canvasInteraction';
import type { ArtworkPlacement, CanvasElement } from '../../types/mockup';

export interface ProjectedSelectionGeometry {
  corners: CanvasPoint[];
  mids: CanvasPoint[];
  rotate: CanvasPoint;
  guides: CanvasPoint[][];
  outline?: CanvasPoint[];
}

// Outside a cylindrical label there is no measured surface. Sampling that
// extension as a polyline creates sharp steps at the silhouette. Draw a smooth
// arc through the three actual handle positions, allowing for foreshortening.
function cylinderEdge(a: CanvasPoint, mid: CanvasPoint, b: CanvasPoint) {
  const left = Math.hypot(mid.x - a.x, mid.y - a.y);
  const right = Math.hypot(b.x - mid.x, b.y - mid.y);
  const t = left / (left + right);
  if (!(t > 0.001 && t < 0.999)) return [a, mid, b];
  const point = (s: number, key: 'x' | 'y') => {
    const offset = mid[key] - (a[key] * (1 - t) + b[key] * t);
    return a[key] * (1 - s) + b[key] * s + offset * s * (1 - s) / (t * (1 - t));
  };
  return Array.from({ length: 33 }, (_, i) => {
    const s = i <= 16 ? t * i / 16 : t + (1 - t) * (i - 16) / 16;
    return { x: point(s, 'x'), y: point(s, 'y') };
  });
}

export function projectSelection(
  element: CanvasElement, aspect: number, project: (u: number, v: number) => CanvasPoint,
  snap?: SnapGuides, shape: ArtworkPlacement['shape'] = 'plane',
): ProjectedSelectionGeometry {
  const uv = canvasElementCorners(element, aspect);
  const corners = uv.map(p => project(p.x, p.y));
  const mids = uv.map((a, i) => {
    const b = uv[(i + 1) % 4];
    return project((a.x + b.x) / 2, (a.y + b.y) / 2);
  });
  const center = project(element.x, element.y), top = mids[0];
  const dx = top.x - center.x, dy = top.y - center.y;
  const { rotateOffset, rotate: diameter } = designTokens.selection;
  const scale = (rotateOffset - diameter / 2) / Math.max(1, Math.hypot(dx, dy));
  const rotate = { x: top.x + dx * scale, y: top.y + dy * scale };
  const line = (a: CanvasPoint, b: CanvasPoint, edge?: number) => {
    if (shape === 'cylinder') {
      return edge === undefined
        ? cylinderEdge(project(a.x, a.y), project((a.x + b.x) / 2, (a.y + b.y) / 2), project(b.x, b.y))
        : cylinderEdge(corners[edge], mids[edge], corners[(edge + 1) % 4]);
    }
    const steps = shape === 'fold' ? 16 : 1;
    return Array.from({ length: steps + 1 }, (_, i) =>
      project(a.x + (b.x - a.x) * i / steps, a.y + (b.y - a.y) * i / steps));
  };
  const outline = shape === 'plane' ? undefined : uv.flatMap((a, i) => line(a, uv[(i + 1) % 4], i).slice(0, -1));
  const guides: CanvasPoint[][] = [];
  const u = snap?.vCenter ? .5 : snap?.vEdge, v = snap?.hCenter ? .5 : snap?.hEdge;
  if (u !== undefined) guides.push(line({ x: u, y: 0 }, { x: u, y: 1 }));
  if (v !== undefined) guides.push(line({ x: 0, y: v }, { x: 1, y: v }));
  return { corners, mids, rotate, guides, outline };
}

function resizeCursor(points: CanvasPoint[], index: number) {
  const a = points[index], b = points[(index + 2) % 4];
  const octant = Math.round(Math.atan2(a.y - b.y, a.x - b.x) * 4 / Math.PI);
  return ['ew-resize', 'nwse-resize', 'ns-resize', 'nesw-resize'][(octant + 4) % 4];
}

/** Perspective belongs to the frame; control sizes stay in CSS pixels, outside the face texture. */
export function ProjectedSelection({ geometry, color, ring, onStart, mockup = false }: {
  geometry: ProjectedSelectionGeometry; color: string; ring: string;
  mockup?: boolean;
  onStart: (event: React.PointerEvent, handle: ElementHandle) => void;
}) {
  const metrics = designTokens.selection;
  const handles = ['nw', 'ne', 'se', 'sw'] as const;
  const edges = ['n', 'e', 's', 'w'] as const;
  const points = (geometry.outline ?? geometry.corners).map((p) => `${p.x},${p.y}`).join(' ');
  return <div data-selection-3d={!mockup || undefined} data-selection-mockup={mockup || undefined}
    onDoubleClick={e => e.stopPropagation()} className="absolute inset-0 z-30 pointer-events-none overflow-visible">
    <svg className="absolute inset-0 w-full h-full overflow-visible" aria-hidden="true">
      {geometry.guides.map((line, i) => <polyline key={i} points={line.map(p => `${p.x},${p.y}`).join(' ')} fill="none" stroke={color} strokeWidth="1" strokeDasharray="4 3" />)}
      {/* On the photo, let the mask pick the face even when this outline crosses another face. */}
      <polygon points={points} fill="transparent" stroke={color} strokeWidth={metrics.stroke} style={{ pointerEvents: mockup ? 'none' : 'all', cursor: 'move', touchAction: 'none', filter: 'drop-shadow(0 0 1px #0008)' }} onPointerDown={e => onStart(e, 'move')} />
      <line x1={geometry.mids[0].x} y1={geometry.mids[0].y} x2={geometry.rotate.x} y2={geometry.rotate.y} stroke={color} strokeWidth={metrics.stroke} />
    </svg>
    {geometry.corners.map((point, i) => <button key={handles[i]} aria-label={`Resize artwork ${handles[i]}`} data-canvas-handle={handles[i]}
      onPointerDown={e => onStart(e, handles[i])} style={{ left: point.x, top: point.y, width: metrics.hit, height: metrics.hit, cursor: resizeCursor(geometry.corners, i) }}
      className="absolute -translate-x-1/2 -translate-y-1/2 pointer-events-auto flex items-center justify-center touch-none group">
      <span style={{ backgroundColor: color, borderColor: ring, width: metrics.corner, height: metrics.corner }} className="rounded-full border-2 shadow-[0_3px_10px_rgba(0,0,0,0.38)] group-hover:scale-125 transition-transform duration-100" />
    </button>)}
    {geometry.mids.map((point, i) => {
      const a = geometry.corners[i], b = geometry.corners[(i + 1) % 4];
      const angle = Math.atan2(b.y - a.y, b.x - a.x) * 180 / Math.PI;
      return <button key={edges[i]} aria-label={`Resize artwork ${edges[i]}`} data-canvas-handle={edges[i]}
        onPointerDown={e => onStart(e, edges[i])} style={{ left: point.x, top: point.y, width: metrics.hit, height: metrics.hit, cursor: resizeCursor(geometry.mids, i) }}
        className="absolute -translate-x-1/2 -translate-y-1/2 pointer-events-auto flex items-center justify-center touch-none group">
        <span style={{ backgroundColor: color, borderColor: ring, width: metrics.edgeLength, height: metrics.edgeWidth, transform: `rotate(${angle}deg)` }} className="rounded-full border-[1.75px] shadow-[0_2px_8px_rgba(0,0,0,0.34)] group-hover:brightness-110" />
      </button>;
    })}
    <button aria-label="Rotate artwork" data-canvas-handle="rotate" onPointerDown={e => onStart(e, 'rotate')}
      style={{ left: geometry.rotate.x, top: geometry.rotate.y, width: metrics.rotate, height: metrics.rotate, backgroundColor: color, borderColor: ring, color: ring }}
      className="absolute -translate-x-1/2 -translate-y-1/2 pointer-events-auto rounded-full border-2 shadow-[0_3px_12px_rgba(0,0,0,0.38)] flex items-center justify-center cursor-grab touch-none hover:scale-115">
      <Icon name="rotate" size="compact" />
    </button>
  </div>;
}
