import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { motion, useReducedMotion } from 'motion/react';
import { designTokens } from '../../design/tokens';
import { getActiveSceneViewRect } from '../../engine/cutoutUtils';
import { blobToRgba } from '../../engine/imageUtils';
import type { MockupGpuRenderer } from '../../engine/gpu/MockupRenderer';
import { layerPixels, type InspectLayer } from '../../engine/layers';
import type { MapKey, MockupScene } from '../../types/mockup';
import { Icon } from '../Icons';
import { MATCH_CUT_IN, MATCH_CUT_OUT } from '../motionConfig';
import { PillButton } from '../ui/Controls';

export type MapJob = {
  key: MapKey | 'savedIds' | 'lighting';
  sceneId: string;
  started: number;
  applying: boolean;
};

type Pixels = ReturnType<typeof layerPixels>;
const checked = new WeakMap<Blob, Pixels>();

function empty(layer: InspectLayer, pixels?: Pixels) {
  return pixels === 'transparent' || (layer.neutral && pixels === layer.neutral);
}

export function hasLayerPreview(layer: InspectLayer, view: number) {
  if (view === 0 || view === 4) return true;
  return !!layer.blob?.size && !empty(layer, checked.get(layer.blob));
}

interface StripProps {
  scene: MockupScene;
  entries: InspectLayer[];
  view: number;
  onChange: (view: number) => void;
  canvas: RefObject<HTMLCanvasElement | null>;
  renderer: RefObject<MockupGpuRenderer | null>;
  ready: boolean;
  restore: () => void;
  busyKey?: MapKey;
}

export function LayerStrip({ scene, entries, view, onChange, canvas, renderer, ready, restore, busyKey }: StripProps) {
  const strip = useRef<HTMLDivElement>(null);
  const scrubbing = useRef(false);
  const reduced = useReducedMotion();
  const [, refresh] = useState(0);
  // The index is the renderer's view number, even when a legacy project has fewer maps.
  const choices = entries.map((entry, index) => ({ ...entry, index }))
    .filter(entry => hasLayerPreview(entry, entry.index));

  useEffect(() => {
    const root = strip.current!;
    const destinations = new Map(Array.from(root.querySelectorAll('canvas'), el => [Number(el.dataset.view), el]));
    const viewRect = getActiveSceneViewRect(scene);
    let cancelled = false;
    // Only recheck apparently blank thumbnails. The original may contain
    // fine details lost in the resize or entirely outside the current crop.
    let checks = Promise.resolve();
    function verify(index: number, ctx: CanvasRenderingContext2D) {
      const entry = entries[index], blob = entry.blob;
      if (!blob || checked.has(blob) || index === 5) return;
      const pixels = layerPixels(ctx.getImageData(0, 0, ctx.canvas.width, ctx.canvas.height).data);
      if (!empty(entry, pixels)) return;
      checks = checks.then(async () => {
        if (cancelled) return;
        const result = checked.get(blob) ?? layerPixels((await blobToRgba(blob)).rgba);
        if (cancelled) return;
        checked.set(blob, result);
        if (empty(entry, result)) refresh(n => n + 1);
      }).catch(() => { /* Keep a preview if the full image could not be verified. */ });
    }
    function draw(index: number, source: HTMLCanvasElement | ImageBitmap, crop: boolean) {
      const dest = destinations.get(index);
      const ctx = dest?.getContext('2d');
      if (!dest || !ctx) return;
      const [x, y, w, h] = crop ? viewRect : [0, 0, 1, 1];
      const ratio = source.width * w / (source.height * h);
      dest.width = Math.max(1, Math.round(128 * Math.min(1, ratio)));
      dest.height = Math.max(1, Math.round(128 * Math.min(1, 1 / ratio)));
      ctx.drawImage(source, source.width * x, source.height * y, source.width * w, source.height * h,
        0, 0, dest.width, dest.height);
      verify(index, ctx);
    }
    // Use the already uploaded textures for the composite, mask, grid and lighting.
    // Restore the selected frame synchronously, before the browser can paint.
    const frame = requestAnimationFrame(() => {
      const gpu = renderer.current, source = canvas.current;
      if (!ready || !gpu || !source) return;
      try {
        for (const index of destinations.keys()) {
          if (index >= 7) continue;
          gpu.render(scene, { viewRect, debugView: index === 1 ? 16 : index });
          draw(index, source, false);
        }
      } finally { restore(); }
    });

    // Decode source PNGs one at a time and release each bitmap immediately.
    async function decodeMaps() {
      for (const index of destinations.keys()) {
        if (cancelled) return;
        if (ready && index < 7) continue;
        const blob = entries[index].blob ?? (index === 0 ? scene.layers.masterBlob : undefined);
        if (!blob) continue;
        const resize = scene.masterWidth >= scene.masterHeight ? { resizeWidth: 192 } : { resizeHeight: 192 };
        const bitmap = await createImageBitmap(blob, resize).catch(() => null);
        if (!bitmap) continue;
        try {
          if (!cancelled) draw(index, bitmap, true);
        } finally { bitmap.close(); }
      }
    }
    void decodeMaps();
    return () => { cancelled = true; cancelAnimationFrame(frame); };
  }, [canvas, renderer, entries, scene, ready, restore]);

  useLayoutEffect(() => {
    const root = strip.current!;
    const selected = root.querySelector<HTMLButtonElement>('[aria-selected=true]');
    if (!selected) {
      onChange(0);
      return;
    }
    const reveal = () => {
      if (!root.clientWidth || root.scrollWidth <= root.clientWidth) return;
      const left = selected.offsetLeft - root.scrollLeft;
      const margin = designTokens.space[3];
      if (left < margin || left + selected.offsetWidth > root.clientWidth - margin) {
        root.scrollTo({ left: selected.offsetLeft - (root.clientWidth - selected.offsetWidth) / 2,
          behavior: reduced ? 'instant' : 'smooth' });
      }
    };
    // The phone dialog is still hidden on its children's first layout pass.
    const observer = new ResizeObserver(reveal);
    observer.observe(root);
    return () => observer.disconnect();
  }, [view, reduced, choices.length, entries, onChange]);

  useEffect(() => {
    const root = strip.current!;
    const scroll = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY) ||
          root.scrollWidth <= root.clientWidth) return;
      event.preventDefault();
      root.scrollLeft += event.deltaY;
    };
    root.addEventListener('wheel', scroll, { passive: false });
    return () => root.removeEventListener('wheel', scroll);
  }, []);

  return (
    <div className="layer-strip" ref={strip} role="listbox" aria-label="Layers" aria-orientation="horizontal"
      onPointerDown={e => {
        if (e.button !== 0 || !e.isPrimary || e.pointerType === 'touch') return;
        scrubbing.current = true;
        e.currentTarget.setPointerCapture(e.pointerId);
        const index = (e.target as HTMLElement).closest('button')?.dataset.index;
        if (index != null) onChange(Number(index));
      }}
      onPointerMove={e => {
        if (!scrubbing.current || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
        const target = document.elementFromPoint(e.clientX, e.clientY)?.closest('button');
        if (!target || !e.currentTarget.contains(target)) return;
        const index = Number(target.dataset.index);
        if (index !== view) onChange(index);
      }}
      onLostPointerCapture={() => { scrubbing.current = false; }}
      onKeyDown={e => {
        const next = e.key === 'Home' ? 0 : e.key === 'End' ? choices.length - 1
          : e.key === 'ArrowRight' ? choices.findIndex(item => item.index === view) + 1
          : e.key === 'ArrowLeft' ? choices.findIndex(item => item.index === view) - 1 : undefined;
        if (next == null) return;
        e.preventDefault();
        e.stopPropagation();
        const position = (next + choices.length) % choices.length;
        onChange(choices[position].index);
        (strip.current?.children[position] as HTMLButtonElement)?.focus({ preventScroll: true });
      }}>
      {choices.map((entry, position) => {
        const selected = view === entry.index;
        const busy = !!busyKey && (entry.key ?? entry.source) === busyKey;
        return (
          <button key={entry.index} data-index={entry.index} type="button" role="option" aria-label={entry.title}
            aria-selected={selected} tabIndex={selected ? 0 : -1} title={entry.title}
            data-source-start={!!entry.key && !choices[position - 1]?.key || undefined}
            onClick={() => onChange(entry.index)}>
            <span className="layer-thumb">
              <canvas data-view={entry.index} aria-hidden="true" />
              {busy && <span className="layer-thumb-busy"><Icon name="loading" size="inline" /></span>}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** A modal phone tray makes the canvas inert. Anchor its action to the same photo
 * from inside the native dialog, including after rotation or a crop change. */
export function MapButton({ frame, mobile, theme, label, name, disabled, onClick }: {
  frame: RefObject<HTMLDivElement | null>;
  mobile: boolean;
  theme: CSSProperties;
  label: string;
  name: string;
  disabled: boolean;
  onClick: () => void;
}) {
  const button = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const target = frame.current, el = button.current;
    if (!mobile || !target || !el) return;
    const place = () => {
      const bounds = target.getBoundingClientRect();
      const container = el.offsetParent?.getBoundingClientRect();
      el.style.left = (bounds.left - (container?.left ?? 0) + designTokens.space[2]) + 'px';
      el.style.top = (bounds.top - (container?.top ?? 0) + designTokens.space[2]) + 'px';
    };
    const observer = new ResizeObserver(place);
    observer.observe(target);
    observer.observe(document.documentElement);
    const gallery = target.closest('.studio-gallery');
    if (gallery) observer.observe(gallery);
    place();
    return () => observer.disconnect();
  }, [mobile, frame]);
  return <PillButton ref={button} style={theme} className="layer-generate" size="compact"
    aria-label={label + ' ' + name} disabled={disabled} onPointerDown={e => e.stopPropagation()} onClick={onClick}>
    {label}
  </PillButton>;
}

export function MapProgress({ job, name }: { job: MapJob; name: string }) {
  const elapsed = () => Math.floor((performance.now() - job.started) / 1000);
  const [seconds, setSeconds] = useState(elapsed);
  const reduced = useReducedMotion();
  useEffect(() => {
    const timer = window.setInterval(() => setSeconds(elapsed()), 250);
    return () => window.clearInterval(timer);
  }, [job.started]);
  return (
    <motion.div className="layer-progress" initial={reduced ? false : { opacity: 0 }}
      animate={{ opacity: 1, transition: MATCH_CUT_IN }} exit={{ opacity: 0, transition: MATCH_CUT_OUT }}>
      <span role="status" className="ui-type-body">{job.applying ? 'Applying' : 'Generating'} {name}…</span>
      <span role="timer" aria-label="Elapsed time" className="font-display tabular-nums-strict">
        {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
      </span>
    </motion.div>
  );
}
