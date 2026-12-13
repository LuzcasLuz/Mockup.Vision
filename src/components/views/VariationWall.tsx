import { useLayoutEffect, useRef, useState } from 'react';
import { useIsMobile } from '../../hooks/useIsMobile';
import type { VariationTile } from '../../types/mockup';
import { VariationCard, VariationZoom, type ZoomSource } from './VariationPreview';
import './VariationWall.css';

const MAX_ZOOM = 2.15;
const TAP_SLOP = 6;
const WHEEL_MS = 86;
const MAX_SPEED = 3.2; // CSS pixels per millisecond
const INITIAL_ZOOM = 1;

type Point = { x: number; y: number };
type Props = {
  variations: VariationTile[];
  selectedIds: number[];
  onToggle: (id: number) => void;
};

function wrap(value: number, span: number) {
  return value - Math.round(value / span) * span;
}

// Put the real buttons nearest the center and use copies only for overflow.
function positionAxis(positions: number[], offset: number, step: number, sheetSize: number) {
  const sheetSpan = sheetSize * step;
  for (let i = 0; i < positions.length; i++) {
    const nearest = wrap(offset + (i % sheetSize) * step, sheetSpan);
    positions[i] = wrap(nearest + Math.floor(i / sheetSize) * sheetSpan, positions.length * step);
  }
}

export function VariationWall({ variations, selectedIds, onToggle }: Props) {
  const mobile = useIsMobile();
  const wallRef = useRef<HTMLDivElement>(null);
  const camera = useRef({ x: 0, y: 0, zoom: INITIAL_ZOOM });
  const suppressClick = useRef(false);
  const [zoom, setZoom] = useState<ZoomSource | null>(null);
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const first = variations[0];
  const aspect = first?.width && first.height ? Math.max(0.55, Math.min(1.85, first.width / first.height)) : 0.8;
  const width = mobile ? 198 : 294;
  const height = Math.round(width / aspect);
  const gap = mobile ? 18 : 34;
  const stepX = width + gap;
  const stepY = height + gap;
  const minZoom = mobile ? 0.6 : 0.56;

  // Repeat complete sheets so every preview stays reachable across wrap seams.
  const sheetCols = variations.length === 24 && !mobile ? 6 : 4;
  const sheetRows = Math.max(1, Math.ceil(variations.length / sheetCols));
  const cols = sheetCols * Math.ceil((viewport.width / (stepX * minZoom) + 1) / sheetCols);
  const rows = sheetRows * Math.ceil((viewport.height / (stepY * minZoom) + 1) / sheetRows);

  useLayoutEffect(() => {
    const wall = wallRef.current!;
    const measure = () => setViewport({ width: wall.clientWidth, height: wall.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(wall);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const wall = wallRef.current!;
    const view = camera.current;
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const tiles = Array.from(wall.querySelectorAll<HTMLElement>('.variation-cell'));
    const offscreen = new Array<boolean>(tiles.length);
    const xs = new Array<number>(cols);
    const ys = new Array<number>(rows);
    const pointers = new Map<number, Point>();
    const halfW = viewport.width / 2;
    const halfH = viewport.height / 2;
    let frame = 0;
    let lastFrame = 0;
    let lastMove = 0;
    let dragging = false;
    let vx = 0;
    let vy = 0;
    // Remaining distance, in CSS pixels. Wheel deltas already include trackpad inertia.
    let glide: { source: 'drag' | 'wheel'; x: number; y: number; decayMs: number } | null = null;
    view.zoom = Math.max(minZoom, view.zoom);
    let targetZoom = view.zoom;
    let anchor = { x: 0, y: 0 };
    let origin = { x: 0, y: 0 };

    function draw() {
      const dx = stepX * view.zoom;
      const dy = stepY * view.zoom;
      const hw = width * view.zoom / 2;
      const hh = height * view.zoom / 2;
      function tileTransform(x: number, y: number) {
        return `translate3d(${x - hw}px,${y - hh}px,0) scale(${view.zoom})`;
      }
      positionAxis(xs, view.x, dx, sheetCols);
      positionAxis(ys, view.y, dy, sheetRows);
      tiles.forEach((tile, i) => {
        const x = xs[i % cols], y = ys[Math.floor(i / cols)];
        const inView = Math.abs(x) <= halfW + hw && Math.abs(y) <= halfH + hh;
        if (!inView && offscreen[i]) return;
        offscreen[i] = !inView;
        tile.style.transform = inView ? tileTransform(x, y) : 'translate3d(-200vw,-200vh,0)';
      });
    }

    function zoomAt(point: Point, zoom: number, destination = point) {
      const from = point;
      const to = destination;
      const ratio = zoom / view.zoom;
      view.x = to.x + (view.x - from.x) * ratio;
      view.y = to.y + (view.y - from.y) * ratio;
      view.zoom = zoom;
    }

    function scheduleDraw() {
      if (!frame) {
        lastFrame = performance.now();
        frame = requestAnimationFrame(tick);
      }
    }

    function tick(now: number) {
      const dt = Math.max(0, now - lastFrame);
      lastFrame = now;
      frame = 0;
      if (reducedMotion.matches && glide?.source === 'drag') glide = null;
      if (glide) {
        // Integrate by elapsed time, so the same gesture travels equally far at 60 and 120 Hz.
        const done = Math.hypot(glide.x, glide.y) < 0.5;
        const decay = done || reducedMotion.matches ? 0 : Math.exp(-dt / glide.decayMs);
        view.x += glide.x * (1 - decay);
        view.y += glide.y * (1 - decay);
        glide.x *= decay;
        glide.y *= decay;
        if (!decay) glide = null;
      }
      if (targetZoom !== view.zoom) {
        const delta = targetZoom - view.zoom;
        zoomAt(anchor, reducedMotion.matches || Math.abs(delta) < 0.0005
          ? targetZoom : view.zoom + delta * (1 - Math.exp(-dt / 65)));
      }
      draw();
      if (glide || targetZoom !== view.zoom) frame = requestAnimationFrame(tick);
      else delete wall.dataset.gliding;
    }

    function stopMotion() {
      glide = null;
      vx = vy = 0;
      targetZoom = view.zoom;
      delete wall.dataset.gliding;
    }

    function wheel(e: WheelEvent) {
      e.preventDefault();
      if (pointers.size) return;
      const mode = e.deltaMode;
      const unit = mode === 1 ? 32 : mode === 2 ? viewport.height : 1;
      if (!e.ctrlKey && !e.metaKey) {
        targetZoom = view.zoom;
        if (glide?.source !== 'wheel') {
          glide = { source: 'wheel', x: 0, y: 0, decayMs: WHEEL_MS };
          wall.dataset.gliding = 'true';
        }
        const horizontal = e.shiftKey && !e.deltaX;
        const dx = -(horizontal ? e.deltaY : e.deltaX) * (mode === 2 ? viewport.width : unit);
        const dy = horizontal ? 0 : -e.deltaY * unit;
        // Discard unfinished travel on reversal instead of fighting the new gesture.
        glide.x = (dx * glide.x < 0 ? 0 : glide.x) + dx;
        glide.y = (dy * glide.y < 0 ? 0 : glide.y) + dy;
        scheduleDraw();
        return;
      }
      glide = null;
      const rect = wall.getBoundingClientRect();
      anchor = { x: e.clientX - rect.left - halfW, y: e.clientY - rect.top - halfH };
      const delta = e.deltaY * unit;
      const factor = Math.exp(-Math.max(-180, Math.min(180, delta)) * (e.ctrlKey ? 0.007 : 0.0024));
      targetZoom = Math.max(minZoom, Math.min(MAX_ZOOM, targetZoom * factor));
      scheduleDraw();
    }

    function down(e: PointerEvent) {
      if (e.button !== 0 || pointers.size >= 2) return;
      // Preserve the pressed action on a tap, including the separate zoom button.
      const target = (e.target as Element).closest('button, .variation-tile') ?? wall;
      target.setPointerCapture(e.pointerId);
      suppressClick.current = pointers.size > 0 || (glide !== null && Math.hypot(glide.x, glide.y) > 8);
      stopMotion();
      if (!pointers.size) {
        const rect = wall.getBoundingClientRect();
        origin = { x: rect.left + halfW, y: rect.top + halfH };
      }
      pointers.set(e.pointerId, { x: e.clientX - origin.x, y: e.clientY - origin.y });
      lastMove = e.timeStamp;
      if (pointers.size === 2) {
        dragging = true;
        wall.dataset.dragging = 'true';
      }
    }

    function move(e: PointerEvent) {
      const prev = pointers.get(e.pointerId);
      if (!prev) return;
      const next = { x: e.clientX - origin.x, y: e.clientY - origin.y };
      if (!dragging && Math.hypot(next.x - prev.x, next.y - prev.y) < TAP_SLOP) return;
      if (!dragging) {
        dragging = true;
        suppressClick.current = true;
        wall.dataset.dragging = 'true';
      }
      const dt = Math.max(4, e.timeStamp - lastMove);
      lastMove = e.timeStamp;
      pointers.set(e.pointerId, next);
      if (pointers.size === 2) {
        const [a, b] = pointers.values();
        const other = a === next ? b : a;
        const before = Math.max(10, Math.hypot(prev.x - other.x, prev.y - other.y));
        const after = Math.max(10, Math.hypot(next.x - other.x, next.y - other.y));
        const center = (p: Point) => ({ x: (p.x + other.x) / 2, y: (p.y + other.y) / 2 });
        targetZoom = Math.max(minZoom, Math.min(MAX_ZOOM, view.zoom * after / before));
        zoomAt(center(prev), targetZoom, center(next));
      } else {
        const from = prev;
        const to = next;
        const dx = to.x - from.x;
        const dy = to.y - from.y;
        view.x += dx;
        view.y += dy;
        // A pause before a flick shouldn't dilute its launch speed.
        const sampleMs = Math.min(dt, 40);
        const blend = 1 - Math.exp(-sampleMs / 24);
        if (dt > 80) vx = vy = 0;
        vx += (dx / sampleMs - vx) * blend;
        vy += (dy / sampleMs - vy) * blend;
      }
      scheduleDraw();
    }

    function release(e: PointerEvent) {
      if (!pointers.delete(e.pointerId)) return;
      const pause = e.timeStamp - lastMove;
      lastMove = e.timeStamp;
      if (pointers.size) return;
      delete wall.dataset.dragging;
      dragging = false;
      if (e.type !== 'pointerup' || pause > 80 || reducedMotion.matches) {
        vx = vy = 0;
        return;
      }
      const speed = Math.hypot(vx, vy);
      const launch = Math.min(speed, MAX_SPEED) * Math.exp(-Math.max(0, pause - 16) / 30);
      if (launch < 0.04) return;
      // Short, precise stops for small adjustments and a long coast after a flick.
      const decayMs = 180 + 270 * Math.min(1, launch / 0.85);
      const travel = launch * decayMs / speed;
      glide = { source: 'drag', x: vx * travel, y: vy * travel, decayMs };
      wall.dataset.gliding = 'true';
      lastFrame = performance.now();
      scheduleDraw();
    }

    function focus(e: FocusEvent) {
      const action = e.target as HTMLElement;
      if (!action.matches(':focus-visible') || pointers.size) return;
      const tile = action.closest<HTMLElement>('.variation-cell');
      if (!tile) return;
      const index = tiles.indexOf(tile);
      if (index < 0) return;
      stopMotion();
      view.x = -(index % cols) * stepX * view.zoom;
      view.y = -Math.floor(index / cols) * stepY * view.zoom;
      draw();
    }

    draw();
    if (zoom) return;
    wall.addEventListener('wheel', wheel, { passive: false });
    wall.addEventListener('pointerdown', down);
    wall.addEventListener('pointermove', move);
    wall.addEventListener('pointerup', release);
    wall.addEventListener('pointercancel', release);
    wall.addEventListener('lostpointercapture', release);
    wall.addEventListener('focusin', focus);
    return () => {
      cancelAnimationFrame(frame);
      delete wall.dataset.gliding;
      delete wall.dataset.dragging;
      wall.removeEventListener('wheel', wheel);
      wall.removeEventListener('pointerdown', down);
      wall.removeEventListener('pointermove', move);
      wall.removeEventListener('pointerup', release);
      wall.removeEventListener('pointercancel', release);
      wall.removeEventListener('lostpointercapture', release);
      wall.removeEventListener('focusin', focus);
    };
  }, [cols, rows, sheetCols, sheetRows, width, height, stepX, stepY, minZoom, viewport, variations.length, zoom]);

  return (
    <>
      <div ref={wallRef} className="variation-wall isolate absolute inset-0 overflow-clip touch-none cursor-grab"
        onClickCapture={e => {
          if (e.detail && suppressClick.current) e.stopPropagation();
        }}>
        {variations.length > 0 && Array.from({ length: rows * cols }, (_, i) => {
          const col = i % cols;
          const row = Math.floor(i / cols);
          const index = (row % sheetRows) * sheetCols + (col % sheetCols);
          const tile = variations[index % variations.length];
          const copy = col >= sheetCols || row >= sheetRows || index >= variations.length;
          // The sheet wraps around (0, 0). Reveal the center, then its neighbors and corners.
          const distance = Math.abs(wrap(col, sheetCols)) + Math.abs(wrap(row, sheetRows));
          return (
            <div key={`${row}-${col}-${tile.id}`} aria-hidden={copy || undefined} data-ring={Math.min(distance, 2)}
              style={{ width, height }} className="variation-cell absolute left-1/2 top-1/2 origin-top-left">
              <VariationCard tile={tile} copy={copy} order={selectedIds.indexOf(tile.id)} onToggle={onToggle}
                onZoom={e => setZoom({ tile, origin: e.currentTarget.parentElement!, keyboard: e.detail === 0 })} />
            </div>
          );
        })}
      </div>
      {zoom && <VariationZoom source={zoom} order={selectedIds.indexOf(zoom.tile.id)}
        onToggle={onToggle} onClose={() => setZoom(null)} />}
    </>
  );
}
