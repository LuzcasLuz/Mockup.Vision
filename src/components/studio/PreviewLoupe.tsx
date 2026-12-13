import { getActiveSceneViewRect } from '../../engine/cutoutUtils';
import { MockupGpuRenderer } from '../../engine/gpu/MockupRenderer';
import { renderSurfaceElementsToCanvas } from '../../engine/gpu/SurfaceCompositor';
import type { MockupScene } from '../../types/mockup';
import { useLayoutEffect, useRef, type RefObject } from 'react';
import { designTokens } from '../../design/tokens';
import type { SceneMiniPalette } from '../../engine/paletteUtils';

interface Props {
  source: RefObject<HTMLCanvasElement | null>;
  refresh: RefObject<(() => void) | null>;
  width: number;
  height: number;
  palette: SceneMiniPalette;
  scene: MockupScene;
  media: Map<string, TexImageSource>;
  originals: Map<string, ImageBitmap>;
  mediaVersion: number;
  debugView: number;
  mapImage?: HTMLImageElement;
}

const { diameter, compact, rim, touchGap } = designTokens.loupe;
const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));

/** Render only the lens region from the master, independent of the preview resolution. */
export function PreviewLoupe(props: Props) {
  const { source, refresh, width, height, palette, scene } = props;
  const inspectingMap = props.debugView >= 7 && props.debugView !== 16;
  const latest = useRef(props);
  useLayoutEffect(() => { latest.current = props; });
  const lens = useRef<HTMLCanvasElement>(null);
  const zoom = useRef(2);
  const shortSide = Math.min(width, height);
  const size = Math.min(shortSide, Math.round(clamp(shortSide * .46, compact, diameter)));
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const pixels = Math.round(size * dpr);

  useLayoutEffect(() => {
    const canvas = source.current, glass = lens.current;
    const ctx = glass?.getContext('2d', { alpha: true });
    if (!canvas || !glass || !ctx) return;
    const radius = size / 2;
    const overhang = radius * .36;
    const align = (v: number) => Math.round(v * dpr) / dpr;
    let x = width / 2, y = height / 2, touch = false, frame = 0;
    let above = false;
    let disposed = false;
    let ready = false;
    let renderer: MockupGpuRenderer | undefined;
    let tile: OffscreenCanvas | undefined;
    let art: OffscreenCanvas | undefined;
    let uploaded: MockupScene['surfaces'] | undefined;
    let version = -1;
    let refreshVideo = false;

    const release = () => {
      ready = false;
      renderer?.dispose();
      renderer = undefined;
      tile?.getContext('webgl2')?.getExtension('WEBGL_lose_context')?.loseContext();
      tile = undefined;
      art = undefined;
    };

    const detail = (sx: number, sy: number, span: number) => {
      if (!ready || !renderer || !tile || !art) return false;
      const { scene: current, originals, media, mediaVersion, debugView } = latest.current;
      const changed = uploaded !== current.surfaces || version !== mediaVersion;
      if (changed || refreshVideo) {
        const sources = new Map(media);
        originals.forEach((bitmap, id) => sources.set(id, bitmap));
        for (const [i, surface] of current.surfaces.entries()) {
          const video = surface.elements.some(el => el.media.kind === 'video');
          if (!changed && !video) continue;
          if (surface.elements.length && renderSurfaceElementsToCanvas(art, surface, sources, 2048, 'high')) {
            renderer.uploadSurfaceMedia(i, art, video);
          } else renderer.clearSurfaceMedia(i);
        }
        uploaded = current.surfaces;
        version = mediaVersion;
        refreshVideo = false;
      }
      const [vx, vy, vw, vh] = getActiveSceneViewRect(current);
      const scale = pixels / span;
      renderer.render(current, {
        viewRect: [vx + sx / width * vw, vy + sy / height * vh, span / width * vw, span / height * vh],
        supersample: true, debugView, previewBlank: true,
        dofReferenceSize: Math.min(width, height) * scale,
      });
      // Clip at the visible crop boundary, including the offset touch lens.
      ctx.save();
      ctx.beginPath();
      ctx.rect(-sx * scale, -sy * scale, width * scale, height * scale);
      ctx.clip();
      ctx.drawImage(tile, 0, 0);
      ctx.restore();
      return true;
    };
    const paint = () => {
      frame = 0;
      const sx = canvas.width / width, sy = canvas.height / height;
      const left = align(clamp(x - radius, -overhang, width - size + overhang));
      const touchTop = above ? y - size - touchGap : y + touchGap;
      const top = align(clamp(touch ? touchTop : y - radius, -overhang, height - size + overhang));
      // Anchor magnification to the pointer even when the rim reaches a corner.
      // For touch, move that same sample to the center of the offset lens.
      const srcX = x - (touch ? radius : x - left) / zoom.current;
      const srcY = y - (touch ? radius : y - top) / zoom.current;
      const span = size / zoom.current;
      glass.style.transform = `translate3d(${left}px, ${top}px, 0)`;
      ctx.clearRect(0, 0, pixels, pixels);
      if (inspectingMap) {
        const { mapImage, scene: current, debugView } = latest.current;
        if (!mapImage) return;
        const [vx, vy, vw, vh] = getActiveSceneViewRect(current);
        const { naturalWidth: w, naturalHeight: h } = mapImage;
        const scale = pixels / span;
        ctx.save();
        ctx.beginPath();
        ctx.rect(-srcX * scale, -srcY * scale, width * scale, height * scale);
        ctx.clip();
        // Do not interpolate categorical surface IDs or the occlusion mask.
        ctx.imageSmoothingEnabled = debugView !== 7 && debugView !== 9;
        ctx.drawImage(mapImage, (vx + srcX / width * vw) * w, (vy + srcY / height * vh) * h,
          span / width * vw * w, span / height * vh * h, 0, 0, pixels, pixels);
        ctx.restore();
        return;
      }
      try {
        if (detail(srcX, srcY, span)) return;
      } catch { release(); }
      // Keep movement responsive while decoding or if a second GPU context is unavailable.
      ctx.drawImage(canvas, srcX * sx, srcY * sy, span * sx, span * sy, 0, 0, pixels, pixels);
    };
    const schedule = () => {
      if (!frame && !glass.hidden) frame = requestAnimationFrame(paint);
    };
    const move = (e: PointerEvent) => {
      if (!e.isPrimary) return;
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      touch = e.pointerType === 'touch';
      x = clamp((e.clientX - rect.left) * width / rect.width, 0, width);
      y = clamp((e.clientY - rect.top) * height / rect.height, 0, height);
      if (touch) {
        // Keep the lens on one side until the finger would cover it.
        const threshold = Math.min(height / 2, size + touchGap - overhang);
        if (e.type === 'pointerdown') above = y > height / 2;
        else if (y < threshold) above = false;
        else if (y > height - threshold) above = true;
      }
      glass.hidden = false;
      schedule();
    };
    const leave = (e: PointerEvent) => {
      if (e.pointerType === 'mouse') glass.hidden = true;
    };
    const wheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) return;
      e.preventDefault();
      const delta = e.deltaY * (e.deltaMode === 1 ? 16 : 1);
      zoom.current = clamp(zoom.current * Math.exp(-delta * .002), 1.5, 4);
      schedule();
    };
    const controller = new AbortController();
    const { signal } = controller;
    canvas.addEventListener('pointerenter', move, { signal });
    canvas.addEventListener('pointerdown', move, { signal });
    canvas.addEventListener('pointermove', move, { signal });
    canvas.addEventListener('pointerleave', leave, { signal });
    canvas.addEventListener('wheel', wheel, { passive: false, signal });
    // A new frame can arrive without a pointer event (video or artwork change).
    refresh.current = () => { refreshVideo = true; schedule(); };
    const load = async () => {
      tile = new OffscreenCanvas(pixels, pixels);
      art = new OffscreenCanvas(1, 1);
      renderer = new MockupGpuRenderer(tile);
      await renderer.loadScene(scene);
      if (!disposed) {
        ready = true;
        schedule();
      }
    };
    if (!inspectingMap) void load().catch(release);
    glass.hidden = false;
    schedule();
    return () => {
      disposed = true;
      release();
      controller.abort();
      cancelAnimationFrame(frame);
      refresh.current = null;
    };
  }, [source, refresh, width, height, size, pixels, dpr, scene.layers, inspectingMap, props.mapImage]);

  return <canvas
    ref={lens}
    aria-hidden="true"
    width={pixels}
    height={pixels}
    className="absolute top-0 left-0 z-20 rounded-full pointer-events-none"
    style={{
      width: size, height: size, boxSizing: 'content-box', margin: -1,
      background: inspectingMap
        ? 'repeating-conic-gradient(#252525 0 25%,#383838 0 50%) 0 / 24px 24px'
        : palette.rightBg,
      outline: `${rim}px solid ${palette.panelDark}`,
      border: `1px solid ${palette.accentLight}`,
    }}
  />;
}
