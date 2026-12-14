import { boardAspect } from '../placements';
import type { CanvasElement, MockupSurface } from '../../types/mockup';

/**
 * Composites all CanvasElements of a MockupSurface onto a crisp
 * transparent RGBA canvas (up to 2048px) ready for zero-copy upload to WebGL2 & Three.js.
 */
export function renderSurfaceElementsToCanvas(
  canvas: HTMLCanvasElement | OffscreenCanvas,
  surface: MockupSurface,
  mediaByElementId: Map<string, TexImageSource>,
  maxDim = 1536,
  quality: 'fast' | 'high' = 'high'
): boolean {
  const aspect = boardAspect(surface.aspectRatio);
  const targetW = aspect >= 1 ? maxDim : Math.max(64, Math.round(maxDim * aspect));
  const targetH = aspect >= 1 ? Math.max(64, Math.round(maxDim / aspect)) : maxDim;

  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }

  const ctx = canvas.getContext('2d') as
    | CanvasRenderingContext2D
    | OffscreenCanvasRenderingContext2D
    | null;
  if (!ctx) return false;

  ctx.clearRect(0, 0, targetW, targetH);

  if (!surface.elements.length) {
    return false;
  }

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = quality === 'fast' ? 'low' : 'high';

  let drewAny = false;
  for (const el of surface.elements) {
    const src = mediaByElementId.get(el.id);
    if (!src) continue;
    if ('videoWidth' in src) {
      if (src.readyState < 2 || src.videoWidth === 0) continue;
    }

    const cx = el.x * targetW;
    const cy = el.y * targetH;
    const w = el.width * targetW;
    const h = el.height * targetH;

    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, el.opacity ?? 1));
    ctx.translate(cx, cy);
    ctx.rotate((el.rotation * Math.PI) / 180);
    try {
      ctx.drawImage(src as CanvasImageSource, -w / 2, -h / 2, w, h);
      drewAny = true;
    } catch {
      // Video frame not decoded yet
    }
    ctx.restore();
  }

  return drewAny;
}

/**
 * Computes an initial centered element box that AUTOMATICALLY FILLS (100% COVER)
 * the entire surface artboard edge-to-edge while preserving exact natural aspect ratio.
 * The user can still pan, zoom out, resize, or rotate freely using the tactile handles.
 */
export function createFittedCanvasElement(
  media: CanvasElement['media'],
  surfaceAspect: number
): CanvasElement {
  const mediaAspect = media.width / Math.max(1, media.height);
  const surfAspect = boardAspect(surfaceAspect);

  let width: number;
  let height: number;

  // Auto-COVER 100% edge-to-edge preserving natural aspect ratio (zero empty checkerboard margins!)
  if (mediaAspect > surfAspect) {
    height = 1.0;
    width = mediaAspect / surfAspect;
  } else {
    width = 1.0;
    height = surfAspect / mediaAspect;
  }

  return {
    id: crypto.randomUUID(),
    x: 0.5,
    y: 0.5,
    width,
    height,
    rotation: 0,
    opacity: 1,
    media,
  };
}
