import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { animate, useMotionValue } from 'motion/react';
import { designTokens } from '../../design/tokens';
import { GalleryPreview, previewAspect } from '../../engine/gpu/GalleryPreview';
import { useAppStore } from '../../store/useAppStore';
import type { MockupScene } from '../../types/mockup';
import { fitFrame, galleryPeek, type Stage } from '../../hooks/useStudioSize';

interface Props {
  children: ReactNode;
  scene: MockupScene;
  scenes: MockupScene[];
  stage: Stage;
  mobile: boolean;
  frame: { width: number; height: number };
  enabled: boolean;
  preview: 'loading' | 'ready' | 'failed';
  mediaReady: boolean;
  media: Map<string, TexImageSource>;
  version: number;
}

interface Drag {
  id: number;
  x: number;
  y: number;
  origin: number;
  lastX: number;
  time: number;
  velocity: number;
  moved: boolean;
}

export function StudioGallery({ children, scene, scenes, stage, mobile, frame, enabled, preview, mediaReady, media, version }: Props) {
  const strip = useRef<HTMLDivElement>(null);
  const previews = useRef(new Map<string, HTMLCanvasElement>());
  const gallery = useRef<GalleryPreview | null>(null);
  const [photosOnly, setPhotosOnly] = useState(false);
  const drag = useRef<Drag | null>(null);
  const suppressClick = useRef(false);
  const travel = useRef(1);
  const offset = useMotionValue(0);
  const index = scenes.findIndex(s => s.id === scene.id);
  const multiple = scenes.length > 1;

  useEffect(() => {
    if (!multiple || photosOnly) return;
    let renderer: GalleryPreview;
    try { renderer = new GalleryPreview(); }
    catch { setPhotosOnly(true); return; }
    gallery.current = renderer;
    return () => {
      renderer.dispose();
      gallery.current = null;
    };
  }, [multiple, photosOnly]);

  useEffect(() => {
    if (mediaReady) gallery.current?.update(scenes, previews.current, media, version);
  }, [scenes, index, media, version, multiple, mediaReady]);

  useLayoutEffect(() => {
    const el = strip.current;
    if (!el || !enabled) return;
    const width = el.clientWidth;
    const peek = width * galleryPeek;
    const step = travel.current = Math.max(1, width / 2 + width * .15 - peek);
    const slides = Array.from(el.children, node => {
      const item = node as HTMLElement;
      const scale = Math.min(1, width * .30 / item.offsetWidth);
      const side = width / 2 + item.offsetWidth * scale / 2 - peek;
      item.style.setProperty('--touch-pad', Math.max(0, designTokens.control.icon - peek) / scale + 'px');
      return { item, slot: Number(item.dataset.slot), scale, side };
    });
    // Cache measurements once. Moving the strip never renders the GPU scene or updates React.
    const draw = (x: number) => {
      for (const { item, slot, scale, side } of slides) {
        const distance = slot * step + x;
        const t = Math.min(1, Math.abs(distance) / step);
        const center = distance + Math.sign(distance) * t * (side - step);
        item.style.transform = center ? `translate3d(${center}px,0,0) scale(${1 - t * (1 - scale)})` : '';
        item.style.opacity = String(1 - .6 * t);
      }
    };
    draw(0);
    const unsubscribe = offset.on('change', draw);
    return () => {
      drag.current = null;
      unsubscribe();
      offset.jump(0);
      for (const { item } of slides) {
        item.style.transform = '';
        item.style.opacity = '';
      }
    };
  }, [enabled, index, scene.id, scenes.length, stage.w, stage.h, frame.width, frame.height, offset]);

  function settle(direction: number, velocity = 0) {
    const target = direction ? scenes[index + direction] : undefined;
    const finish = () => {
      if (target) useAppStore.getState().selectScene(target.id);
    };
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      offset.jump(0);
      finish();
      return;
    }
    animate(offset, target ? -direction * travel.current : 0, {
      type: 'spring', ...designTokens.motion.layout, velocity, restDelta: .5, restSpeed: 10, onComplete: finish,
    });
  }

  useEffect(() => {
    if (!enabled) return;
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || drag.current ||
          useAppStore.getState().selectedElementId ||
          (event.target instanceof Element && event.target.closest('input,textarea,select,[role=slider],[role=dialog],[contenteditable=true]'))) return;
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      settle(event.key === 'ArrowLeft' ? -1 : 1);
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [enabled, scenes, index]);

  function down(e: PointerEvent<HTMLDivElement>) {
    suppressClick.current = false;
    if (!enabled || !e.isPrimary || e.button !== 0) return;
    // Wait for a tap before clearing selection in the artwork editor.
    e.stopPropagation();
    offset.stop();
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, origin: offset.get(),
      lastX: e.clientX, time: e.timeStamp, velocity: 0, moved: false };
    (e.target as Element).setPointerCapture(e.pointerId);
  }

  function move(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    const dx = e.clientX - d.x, dy = e.clientY - d.y;
    if (!d.moved) {
      if (Math.hypot(dx, dy) < 6) return;
      suppressClick.current = true;
      if (Math.abs(dx) <= Math.abs(dy)) {
        drag.current = null;
        settle(0);
        return;
      }
      d.moved = true;
    }
    const dt = e.timeStamp - d.time;
    if (dt > 0) d.velocity = .35 * d.velocity + .65 * (e.clientX - d.lastX) * 1000 / dt;
    d.lastX = e.clientX;
    d.time = e.timeStamp;
    const x = d.origin + dx;
    const limit = scenes[index - Math.sign(x)] ? travel.current : 0;
    offset.set(Math.sign(x) * (Math.min(Math.abs(x), limit) + .18 * Math.max(0, Math.abs(x) - limit)));
  }

  function end(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    drag.current = null;
    if (e.type !== 'pointerup' || !d.moved) {
      if (offset.get()) settle(0);
      return;
    }
    const x = offset.get();
    const v = e.timeStamp - d.time > 80 ? 0 : Math.max(-1800, Math.min(1800, d.velocity));
    const flick = Math.abs(x) > 12 && Math.abs(v) > 500 && Math.sign(v) === Math.sign(x);
    const direction = flick || Math.abs(x) > travel.current * .32 ? -Math.sign(x) : 0;
    settle(direction, scenes[index - Math.sign(x)] ? v : 0);
  }

  return (
    <div ref={strip} className="studio-gallery absolute inset-0 z-10 flex items-center justify-center"
      style={{ touchAction: enabled ? 'pan-y pinch-zoom' : undefined, cursor: enabled ? 'grab' : undefined }}
      onPointerDown={down} onPointerMove={move} onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end}
      onClickCapture={e => {
        if (suppressClick.current && e.detail) {
          e.preventDefault();
          e.stopPropagation();
        } else if (enabled && !(e.target as Element).closest('button')) {
          useAppStore.getState().setSelectedElementId(null);
        }
      }}
      onDoubleClickCapture={e => { if (suppressClick.current) e.stopPropagation(); }}>
      <div data-slot="0" data-gallery-id={scene.id} className="relative isolate shrink-0" style={frame}>
        {children}
      </div>
      {multiple && [-2, -1, 0, 1, 2].map(slot => {
        const image = scenes[index + slot];
        if (!image) return null;
        // Preload one extra neighbor on either side so the next edge slides in with the photo.
        const adjacent = enabled && Math.abs(slot) === 1;
        // Keep a rendered tile on screen during handoff. Never flash a bare photo
        // over a working editor if only the offscreen renderer is unavailable.
        const visible = slot ? enabled : photosOnly ? preview === 'failed' : preview !== 'ready';
        const size = slot ? fitFrame(stage, mobile, previewAspect(image), !!image.transparentBg, false, multiple) : frame;
        return (
          <button key={image.id} data-slot={slot} data-gallery-id={image.id} type="button"
            aria-label={adjacent ? (slot < 0 ? 'Previous image' : 'Next image') : undefined}
            aria-hidden={!adjacent} disabled={!adjacent} onClick={() => settle(slot)}
            className="absolute rounded-[var(--ui-radius-canvas)] cursor-pointer disabled:pointer-events-none before:absolute before:inset-[calc(-1*var(--touch-pad))]"
            style={{ ...size, visibility: visible ? 'visible' : 'hidden' }}>
            {photosOnly ? <img src={image.layers.masterUrl} alt="" draggable={false}
              className="absolute inset-0 w-full h-full object-cover rounded-[inherit]" /> : <canvas ref={node => {
              if (node) previews.current.set(image.id, node);
              else previews.current.delete(image.id);
            }} className="absolute inset-0 w-full h-full rounded-[inherit]" />}
          </button>
        );
      })}
    </div>
  );
}
