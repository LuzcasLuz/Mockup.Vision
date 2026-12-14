import { boardAspect } from '../placements';
import { designTokens } from '../../design/tokens';
import { writePsdUint8Array, type Layer, type LinkedFile, type Psd, type Warp } from 'ag-psd';
import { hasScreenGlow, MockupGpuRenderer } from './MockupRenderer';
import { renderFilmCanvas } from './FilmSimulation';
import { yieldExport } from './exporter';
import { imagePixels } from '../imageUtils';
import { appliedMaskBlob, maskOffsetPx } from '../maskOffset';
import { boardResolution, documentSize, hasCutout, imageExportSize, type Dimensions } from './exportPlan';
import { LABEL_STEP, placementIndex, unwarpUv } from '../placements';
import { getActiveSceneViewRect } from '../cutoutUtils';
import type {
  ArtworkPlacement,
  CompositingSettings,
  CropState,
  MockupScene,
  MockupSurface,
  Point2D,
} from '../../types/mockup';

export interface PsdExportOptions {
  scene: MockupScene;
  mediaByElementId: Map<string, TexImageSource>;
  staticBitmapsByElementId?: Map<string, ImageBitmap>;
  /** Cap longest side of output PSD (e.g. 2048 for fast 2K, 4096 for full 4K native) */
  maxDimension?: number;
  /** Whether to embed the user's currently placed artwork inside each Smart Object */
  includeArtwork?: boolean;
  /** Optional diagnostic layers. Applied masks and editable effects are always included. */
  includeProcessedMaps?: boolean;
  onProgress?: (pct: number) => void;
}

export interface PsdExportResult {
  blob: Blob;
  width: number;
  height: number;
  surfaceCount: number;
}

function makeCanvas(width: number, height: number): HTMLCanvasElement {
  // ag-psd types its 2D canvas inputs as DOM canvases, including in workers.
  const c = typeof document === 'undefined'
    ? new OffscreenCanvas(1, 1) as unknown as HTMLCanvasElement
    : document.createElement('canvas');
  c.getContext('2d', { willReadFrequently: true });
  c.width = Math.max(1, Math.round(width));
  c.height = Math.max(1, Math.round(height));
  return c;
}

function cropCanvasRegion(
  src: HTMLCanvasElement,
  left: number,
  top: number,
  width: number,
  height: number
): HTMLCanvasElement {
  const c = makeCanvas(width, height);
  const ctx = c.getContext('2d')!;
  ctx.drawImage(src, left, top, width, height, 0, 0, width, height);
  return c;
}

/**
 * Computes tight pixel bounds (with small padding) for a surface inside the cropped output PSD
 * so Smart Object / Shadow / Reflection layers only store pixels where the surface actually exists!
 */
function computeSurfacePixelBounds(
  surf: MockupSurface,
  crop: CropState,
  outW: number,
  outH: number,
  pad = 16
): { left: number; top: number; right: number; bottom: number; width: number; height: number } {
  const xs = [surf.bbox[0], surf.bbox[2], ...(surf.placements ? [] : surf.corners.map((c) => c.x))];
  const ys = [surf.bbox[1], surf.bbox[3], ...(surf.placements ? [] : surf.corners.map((c) => c.y))];
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);

  const left = Math.max(0, Math.floor(((minX - crop.x) / Math.max(1e-5, crop.w)) * outW) - pad);
  const top = Math.max(0, Math.floor(((minY - crop.y) / Math.max(1e-5, crop.h)) * outH) - pad);
  const right = Math.min(outW, Math.ceil(((maxX - crop.x) / Math.max(1e-5, crop.w)) * outW) + pad);
  const bottom = Math.min(outH, Math.ceil(((maxY - crop.y) / Math.max(1e-5, crop.h)) * outH) + pad);

  if (surf.placements && (right <= left || bottom <= top)) {
    return { left: 0, top: 0, right: 1, bottom: 1, width: 1, height: 1 };
  }
  if (right <= left + 4 || bottom <= top + 4) {
    return { left: 0, top: 0, right: outW, bottom: outH, width: outW, height: outH };
  }
  return { left, top, right, bottom, width: right - left, height: bottom - top };
}
function makeGuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().toLowerCase();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
    const r = (Math.random() * 16) | 0;
    const v = ch === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function renderCroppedBitmap(
  bmp: ImageBitmap,
  crop: CropState,
  outW: number,
  outH: number,
  smooth = true
): HTMLCanvasElement {
  const canvas = makeCanvas(outW, outH);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not initialize 2D context for PSD layer.');
  ctx.imageSmoothingEnabled = smooth;
  ctx.imageSmoothingQuality = 'high';
  const sx = crop.x * bmp.width;
  const sy = crop.y * bmp.height;
  const sw = Math.max(1, crop.w * bmp.width);
  const sh = Math.max(1, crop.h * bmp.height);
  ctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, outW, outH);
  return canvas;
}

async function renderCroppedBlobToCanvas(blob: Blob, crop: CropState, w: number, h: number, smooth = true) {
  const bmp = await createImageBitmap(blob);
  try {
    return renderCroppedBitmap(bmp, crop, w, h, smooth);
  } finally {
    bmp.close();
  }
}

// Match the GPU's categorical lookup. Below 15% opacity a PNG decoded via
// premultiplied canvas pixels can no longer distinguish neighboring green IDs.
function sourcePlacement(
  data: Uint8ClampedArray, width: number, height: number, u: number, v: number, count: number
): number {
  const x = Math.floor(u), y = Math.floor(v);
  const p = 4 * (y * width + x);
  const id = placementIndex(data[p + 1]);
  if (data[p + 3] >= 39 && id >= 0 && id < count) return id;

  let best = -1, nearest = -1;
  for (let j = Math.max(0, y - 1); j <= Math.min(height - 1, y + 1); j++) {
    for (let i = Math.max(0, x - 1); i <= Math.min(width - 1, x + 1); i++) {
      const k = 4 * (j * width + i);
      const candidate = placementIndex(data[k + 1]);
      if (data[k + 3] < 39 || candidate < 0 || candidate >= count) continue;
      const score = data[k + 3] / (0.25 + (i + 0.5 - u) ** 2 + (j + 0.5 - v) ** 2);
      if (score > best) {
        best = score;
        nearest = candidate;
      }
    }
  }
  return nearest;
}

// Scale coverage once. Only replace G, using native texels before resizing
// can blend two distinct placements. A single placement needs only alpha.
async function readPackedMask(blob: Blob, crop: CropState, w: number, h: number, count: number) {
  const bmp = await createImageBitmap(blob);
  try {
    const canvas = renderCroppedBitmap(bmp, crop, w, h);
    const ctx = canvas.getContext('2d')!;
    const rgba = ctx.getImageData(0, 0, w, h).data;
    canvas.width = canvas.height = 1;
    if (count <= 1) return rgba;

    const dx = (crop.w * bmp.width) / w, dy = (crop.h * bmp.height) / h;
    const x0 = crop.x * bmp.width, y0 = crop.y * bmp.height;
    // Keep only the source rows contributing to this band, plus a neighbor
    // on each side for edge IDs. Avoid retaining another full 8K buffer.
    canvas.width = bmp.width;
    canvas.height = Math.min(bmp.height, Math.ceil(128 * dy) + 3);
    for (let row = 0; row < h; row += 128) {
      const start = Math.max(0, Math.floor(y0 + (row + 0.5) * dy) - 1);
      const lines = Math.min(canvas.height, bmp.height - start);
      ctx.clearRect(0, 0, canvas.width, lines);
      ctx.drawImage(bmp, 0, -start);
      // Read the browser-backed ImageData properties once per band, not once per pixel.
      const { width, height, data } = ctx.getImageData(0, 0, canvas.width, lines);
      for (let y = row; y < Math.min(row + 128, h); y++) {
        const v = y0 + (y + 0.5) * dy - start;
        for (let x = 0; x < w; x++) {
          const p = 4 * (y * w + x);
          if (!rgba[p + 3]) continue;
          const id = sourcePlacement(data, width, height, x0 + (x + 0.5) * dx, v, count);
          rgba[p + 1] = (id + 1) * LABEL_STEP;
        }
      }
    }
    canvas.width = canvas.height = 1;
    return rgba;
  } finally {
    bmp.close();
  }
}

/**
 * Extracts a crisp grayscale Photoshop Layer Mask (RGB = alpha) for a specific surface ID
 * from the packed RGBA mask. G carries placement IDs and A the source coverage.
 */
function buildSurfaceMaskImageData(
  rgba: Uint8ClampedArray,
  outW: number,
  bounds: ReturnType<typeof computeSurfacePixelBounds>,
  surfaceId: number,
  multiFace: boolean,
  instance?: number
): ImageData {
  const { width, height, left, top } = bounds;
  const mask = new ImageData(width, height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const src = ((y + top) * outW + x + left) * 4;
      const dst = (y * width + x) * 4;
      const visible = !multiFace || (instance !== undefined
        ? placementIndex(rgba[src + 1]) === instance
        : Math.round(rgba[src] / 40) === surfaceId);
      const val = visible ? rgba[src + 3] : 0;
      mask.data[dst] = mask.data[dst + 1] = mask.data[dst + 2] = val;
      mask.data[dst + 3] = 255;
    }
  return mask;
}

/**
 * Builds a clean, editable child PSD (`Design_XX.psd`) to embed inside a Photoshop Smart Object.
 * - Preserves every CanvasElement as its own editable layer inside the Smart Object!
 * - When empty (or `includeArtwork = false`), creates a clean studio template guide so
 *   designers immediately see perspective & upright orientation upon opening in Photoshop/Photopea.
 */
async function buildSmartObjectChildPsd(
  surface: MockupSurface,
  soW: number,
  soH: number,
  fullResMedia: Map<string, TexImageSource>,
  includeArtwork: boolean
) {
  const hasUserArt = includeArtwork && surface.elements.length > 0;

  // Background white base layer (visible for blank template; hidden toggleable layer when user has transparent artwork)
  const bgCanvas = makeCanvas(soW, soH);
  const bgCtx = bgCanvas.getContext('2d')!;
  bgCtx.fillStyle = hasUserArt ? '#ffffff' : '#f7f7f7';
  bgCtx.fillRect(0, 0, soW, soH);

  const childLayers: Layer[] = [
    {
      name: 'Background (White Base)',
      hidden: hasUserArt,
      opacity: 1,
      blendMode: 'normal',
      canvas: bgCanvas,
    },
  ];

  // Composite preview canvas (both for child PSD composite & for GPU-warping the parent Smart Object!)
  const compositeCanvas = makeCanvas(soW, soH);
  const compCtx = compositeCanvas.getContext('2d')!;
  compCtx.imageSmoothingEnabled = true;
  compCtx.imageSmoothingQuality = 'high';

  if (!hasUserArt) {
    compCtx.drawImage(bgCanvas, 0, 0);

    // Minimal Swiss editorial guide layer so empty template PSDs clearly show upright orientation
    const guideCanvas = makeCanvas(soW, soH);
    const gctx = guideCanvas.getContext('2d')!;
    const pad = Math.round(Math.min(soW, soH) * 0.06);
    gctx.strokeStyle = 'rgba(0,0,0,0.16)';
    gctx.lineWidth = Math.max(2, Math.round(Math.min(soW, soH) * 0.004));
    gctx.strokeRect(pad, pad, soW - pad * 2, soH - pad * 2);

    // Subtle center cross
    gctx.beginPath();
    gctx.moveTo(soW * 0.5 - pad * 0.5, soH * 0.5);
    gctx.lineTo(soW * 0.5 + pad * 0.5, soH * 0.5);
    gctx.moveTo(soW * 0.5, soH * 0.5 - pad * 0.5);
    gctx.lineTo(soW * 0.5, soH * 0.5 + pad * 0.5);
    gctx.stroke();

    const fontSize = Math.max(24, Math.round(Math.min(soW, soH) * 0.075));
    gctx.fillStyle = 'rgba(0,0,0,0.45)';
    gctx.font = `400 ${fontSize}px ${designTokens.font.family}`;
    gctx.textAlign = 'center';
    gctx.textBaseline = 'middle';
    gctx.fillText(`DESIGN ${surface.label}`, soW * 0.5, soH * 0.5 - fontSize * 0.85);
    gctx.font = `400 ${Math.round(fontSize * 0.48)}px ${designTokens.font.family}`;
    gctx.fillStyle = 'rgba(0,0,0,0.30)';
    gctx.fillText('Place your artwork here & save', soW * 0.5, soH * 0.5 + fontSize * 0.95);

    compCtx.drawImage(guideCanvas, 0, 0);
    childLayers.push({
      name: 'Guide (Hide or Replace)',
      opacity: 1,
      blendMode: 'normal',
      canvas: guideCanvas,
    });
  } else {
    // Emit each placed CanvasElement as its own editable layer inside the Smart Object!
    for (let idx = 0; idx < surface.elements.length; idx++) {
      const el = surface.elements[idx];
      const src = fullResMedia.get(el.id);
      if (!src || ('videoWidth' in src && (src.readyState < 2 || src.videoWidth === 0))) {
        throw new Error('Artwork is still loading. Wait for all designs to appear before exporting the PSD.');
      }

      const elCanvas = makeCanvas(soW, soH);
      const ectx = elCanvas.getContext('2d')!;
      ectx.imageSmoothingEnabled = true;
      ectx.imageSmoothingQuality = 'high';

      const cx = el.x * soW;
      const cy = el.y * soH;
      const w = el.width * soW;
      const h = el.height * soH;

      ectx.save();
      ectx.translate(cx, cy);
      ectx.rotate((el.rotation * Math.PI) / 180);
      try {
        ectx.drawImage(src as CanvasImageSource, -w / 2, -h / 2, w, h);
      } catch {
        throw new Error('Could not embed artwork on surface ' + surface.label + '.');
      }
      ectx.restore();

      const opacity = Math.max(0, Math.min(1, el.opacity ?? 1));
      compCtx.save();
      compCtx.globalAlpha = opacity;
      compCtx.drawImage(elCanvas, 0, 0);
      compCtx.restore();

      childLayers.push({
        name: `Artwork ${idx + 1}`,
        opacity,
        blendMode: 'normal',
        canvas: elCanvas,
      });
    }
  }

  const childPsd: Psd = {
    width: soW,
    height: soH,
    channels: 4,
    bitsPerChannel: 8,
    colorMode: 3, // RGB
    canvas: compositeCanvas,
    children: childLayers,
  };

  await compressLayers(childLayers);
  const childPsdBytes = await encodePsd(childPsd);

  return { childPsdBytes, compositeCanvas };
}

/**
 * Builds an optional smooth 4x4 cubic Bezier cylindrical envelope warp in Smart Object local space
 * so cylindrical bottles/cans bend gracefully when edited inside Photoshop!
 */
function buildCylindricalWarp(soW: number, soH: number, cameraPitchRad: number): Warp {
  // Subtle vertical sag along the horizontal center matching camera pitch
  const sag = Math.max(-0.14, Math.min(0.14, Math.sin(cameraPitchRad) * 0.16)) * soH;
  const xs = [0, soW / 3, (soW * 2) / 3, soW];
  const ys = [0, soH / 3, (soH * 2) / 3, soH];
  const meshPoints: Array<{ x: number; y: number }> = [];

  for (let row = 0; row < 4; row++) {
    for (let col = 0; col < 4; col++) {
      const archWeight = col === 1 || col === 2 ? 1.0 : 0.0;
      meshPoints.push({
        x: xs[col],
        y: ys[row] + sag * archWeight,
      });
    }
  }

  return {
    style: 'custom',
    value: 0,
    perspective: 0,
    perspectiveOther: 0,
    rotate: 'horizontal',
    bounds: {
      top: { value: 0, units: 'Pixels' },
      left: { value: 0, units: 'Pixels' },
      bottom: { value: soH, units: 'Pixels' },
      right: { value: soW, units: 'Pixels' },
    },
    uOrder: 4,
    vOrder: 4,
    customEnvelopeWarp: { meshPoints },
  };
}

// Photoshop expects cubic control points in unprojected Smart Object pixels.
// Interpolate the inverse UV field at the thirds along each axis.
function placementWarp(p: ArtworkPlacement, settings: CompositingSettings, w: number, h: number): Warp {
  const points = Array.from({ length: 16 }, (_, i) => {
    const q = unwarpUv(p, settings, (i % 4) / 3, Math.floor(i / 4) / 3);
    return { x: q.x * w, y: q.y * h };
  });
  for (const stride of [1, 4])
    for (let line = 0; line < 4; line++) {
      const base = stride === 1 ? line * 4 : line;
      const [a, b, c, d] = [0, 1, 2, 3].map((i) => points[base + i * stride]);
      for (const key of ['x', 'y'] as const) {
        const s = 27 * b[key] - 8 * a[key] - d[key];
        const t = 27 * c[key] - a[key] - 8 * d[key];
        b[key] = (2 * s - t) / 18;
        c[key] = (2 * t - s) / 18;
      }
    }
  return { ...buildCylindricalWarp(w, h, 0), customEnvelopeWarp: { meshPoints: points } };
}

/**
 * Renders tiled WebGL2 output into an HTMLCanvasElement (handles 4K cleanly with 4x RGSS supersampling!).
 */
async function renderTiledWebGLToCanvas(
  renderer: MockupGpuRenderer,
  tileCanvas: OffscreenCanvas,
  scene: MockupScene,
  outW: number,
  outH: number,
  opts: { artOnlySurfaceIndex?: number; supersample?: boolean; debugView?: number }
): Promise<HTMLCanvasElement> {
  const TILE_SIZE = 2048;
  const outCanvas = makeCanvas(outW, outH);
  const outCtx = outCanvas.getContext('2d')!;
  const vr = getActiveSceneViewRect(scene, { forExport: true });
  const useTransparent = Boolean(
    !opts.debugView &&
      opts.artOnlySurfaceIndex === undefined &&
      scene.transparentBg &&
      scene.layers.objectMaskBlob &&
      scene.layers.objectBbox
  );

  const cols = Math.ceil(outW / TILE_SIZE);
  const rows = Math.ceil(outH / TILE_SIZE);

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const tx = c * TILE_SIZE;
      const ty = r * TILE_SIZE;
      const tw = Math.min(TILE_SIZE, outW - tx);
      const th = Math.min(TILE_SIZE, outH - ty);

      const bleed =
        opts.artOnlySurfaceIndex === undefined && !opts.debugView && scene.compositing.dofStrength > 0.001
          ? Math.ceil(Math.min(outW, outH) * 0.025) + 4
          : 0;
      const l = Math.min(bleed, tx),
        t = Math.min(bleed, ty);
      const rw = tw + l + Math.min(bleed, outW - tx - tw),
        rh = th + t + Math.min(bleed, outH - ty - th);
      if (tileCanvas.width !== rw) tileCanvas.width = rw;
      if (tileCanvas.height !== rh) tileCanvas.height = rh;
      renderer.render(scene, {
        viewRect: [
          vr[0] + ((tx - l) / outW) * vr[2],
          vr[1] + ((ty - t) / outH) * vr[3],
          (rw / outW) * vr[2],
          (rh / outH) * vr[3],
        ],
        dofReferenceSize: Math.min(outW, outH),
        supersample: opts.supersample ?? true,
        transparentBg: useTransparent,
        artOnlySurfaceIndex: opts.artOnlySurfaceIndex,
        debugView: opts.debugView,
        film: false,
      });
      outCtx.drawImage(tileCanvas, l, t, tw, th, tx, ty, tw, th);
      if (r + 1 < rows || c + 1 < cols) await yieldExport();
    }
  }

  return outCanvas;
}

/**
 * Exports the current studio state as an agency-ready layered `.psd` file with:
 * - Embedded editable Smart Objects (`Design 01.psd`, ...) with 8-corner perspective transforms & cylindrical warp
 * - Pixel-accurate anti-aliased Layer Masks preserving occluders (Dynamic Island, bezels, rounded corners)
 * - Separate `Shadows & Texture` (Multiply) and `Reflections & Glare` (Screen) layers
 * - Full-res `Base Photo` layer + pre-rendered composite preview for Finder/Quick Look/Photopea/Photoshop!
 */
interface SharedSmartObject {
  id: string;
  width: number;
  height: number;
  data: Uint8Array;
  canvas: HTMLCanvasElement;
}
async function buildScenePsd(
  opts: PsdExportOptions,
  { width: outW, height: outH }: Dimensions,
  shared: Map<string, SharedSmartObject>
): Promise<{ psd: Psd; width: number; height: number }> {
  const { scene, onProgress } = opts;
  const includeArtwork = opts.includeArtwork ?? true;
  const owners = scene.surfaces.flatMap((s, slot) => s.placements?.map(() => slot) ?? [slot]);
  const placements = scene.surfaces[0]?.placements ? scene.surfaces.flatMap((s) => s.placements!) : undefined;

  const activeVr = getActiveSceneViewRect(scene, { forExport: true });
  const crop: CropState = {
    ...scene.crop,
    x: activeVr[0],
    y: activeVr[1],
    w: activeVr[2],
    h: activeVr[3],
  };
  const isTransparent = hasCutout(scene);

  // Prefer full-res 4K static ImageBitmaps for image elements, falling back to live video frames
  const fullResMedia = new Map<string, TexImageSource>(opts.mediaByElementId);
  if (opts.staticBitmapsByElementId) {
    opts.staticBitmapsByElementId.forEach((bmp, id) => fullResMedia.set(id, bmp));
  }

  // The editable object mask comes from the composited alpha, not the diagnostic cutout.
  onProgress?.(14);
  const [basePhotoCanvas, whitePlateCanvas, maskRgba, reflectionCanvas] = await Promise.all([
    renderCroppedBlobToCanvas(scene.layers.masterBlob, crop, outW, outH),
    renderCroppedBlobToCanvas(scene.layers.whitePlateBlob, crop, outW, outH),
    appliedMaskBlob(scene).then(blob => readPackedMask(blob, crop, outW, outH, placements?.length ?? 0)),
    scene.layers.reflectionBlob
      ? renderCroppedBlobToCanvas(scene.layers.reflectionBlob, crop, outW, outH)
      : Promise.resolve(null),
  ]);

  onProgress?.(28);

  // 2. Spin up alpha-capable WebGL2 renderer to pre-render pixel-exact warped Smart Object layers & composite
  const tileCanvas = new OffscreenCanvas(Math.min(outW, 2048), Math.min(outH, 2048));
  const gpuRenderer = new MockupGpuRenderer(tileCanvas, { alpha: true });
  try {
    await gpuRenderer.loadScene(scene);

    const linkedFiles: LinkedFile[] = [];
    const surfaceGroups: Layer[] = [];
    const outputs =
      placements?.map((p, i) => ({
        ...scene.surfaces[owners[i]],
        ...p,
        label: String(i + 1).padStart(2, '0'),
      })) ?? scene.surfaces;
    const multiFace = outputs.length > 1;
    let sharedPixels: HTMLCanvasElement | undefined;
    const compSettings = scene.compositing;

    const toDocCoords = (p: Point2D): [number, number] => [
      ((p.x - crop.x) / Math.max(1e-5, crop.w)) * outW,
      ((p.y - crop.y) / Math.max(1e-5, crop.h)) * outH,
    ];

    // 3. Build Smart Object + Layers for each surface
    for (let i = 0; i < outputs.length; i++) {
      const surf = outputs[i];
      const aspect = boardAspect(surf.aspectRatio);
      const slot = owners[i];
      const soLong = boardResolution(scene.surfaces[slot], outW, outH, activeVr);
      let soW = aspect >= 1 ? soLong : Math.max(128, Math.round(soLong * aspect));
      let soH = aspect >= 1 ? Math.max(128, Math.round(soLong / aspect)) : soLong;

      const sharedKey = surf.artworkKey ?? `face-${slot}`;
      const existing = shared.get(sharedKey);
      if (existing) {
        soW = existing.width;
        soH = existing.height;
      }
      const built = existing
        ? { childPsdBytes: existing.data, compositeCanvas: existing.canvas }
        : await buildSmartObjectChildPsd(surf, soW, soH, fullResMedia, includeArtwork);

      const { childPsdBytes, compositeCanvas: flatArtworkCanvas } = built;

      // One render for the entire repeated set. Per-copy masks isolate its regions.
      if (owners[i - 1] !== slot) sharedPixels = undefined;
      let warpedArtCanvas = sharedPixels;
      if (!warpedArtCanvas) {
        gpuRenderer.uploadSurfaceMedia(slot, flatArtworkCanvas, false);
        warpedArtCanvas = await renderTiledWebGLToCanvas(gpuRenderer, tileCanvas, scene, outW, outH, {
          artOnlySurfaceIndex: slot,
          supersample: true,
        });
        if (placements) sharedPixels = warpedArtCanvas;
      }

      const linkedId = existing?.id ?? makeGuid();
      if (!existing)
        shared.set(sharedKey, {
          id: linkedId,
          width: soW,
          height: soH,
          data: childPsdBytes,
          canvas: flatArtworkCanvas,
        });
      const placedGuid = makeGuid();
      const part = scene.surfaces[slot].role ?? 'Design';
      const fileName = `Design_${surf.label}_${part}.psd`;

      if (!existing)
        linkedFiles.push({
          id: linkedId,
          name: fileName,
          type: '8BPS',
          creator: '8BIM',
          data: childPsdBytes,
        });

      const [tlX, tlY] = toDocCoords(surf.corners[0]);
      const [trX, trY] = toDocCoords(surf.corners[1]);
      const [brX, brY] = toDocCoords(surf.corners[2]);
      const [blX, blY] = toDocCoords(surf.corners[3]);
      const transform = [tlX, tlY, trX, trY, brX, brY, blX, blY];

      const warp = placements?.[i].mesh
        ? placementWarp(placements[i], compSettings, soW, soH)
        : scene.geometryMode === 'cylindrical' && scene.cylindricalMeta
          ? buildCylindricalWarp(soW, soH, scene.cylindricalMeta.cameraPitchRad)
          : undefined;

      // Preserve the full bleed when a crop is enlarged for export.
      const scale = Math.max(outW / (crop.w * scene.masterWidth), outH / (crop.h * scene.masterHeight));
      const extra = Math.ceil(Math.max(0, maskOffsetPx(compSettings.maskOffset)) * scale);
      const bounds = computeSurfacePixelBounds(surf, crop, outW, outH, 16 + extra);
      const warpedCropped = cropCanvasRegion(
        warpedArtCanvas,
        bounds.left,
        bounds.top,
        bounds.width,
        bounds.height
      );

      const smartObjectLayer: Layer = {
        name: `${part} ${surf.label} · Edit Smart Object`,
        layerColor: 'red',
        opacity: 1,
        blendMode: 'normal',
        top: bounds.top,
        left: bounds.left,
        bottom: bounds.bottom,
        right: bounds.right,
        canvas: warpedCropped,
        placedLayer: {
          id: linkedId,
          placed: placedGuid,
          type: 'raster',
          width: soW,
          height: soH,
          resolution: { value: 72, units: 'Density' },
          transform,
          nonAffineTransform: transform,
          ...(warp ? { warp } : {}),
        },
      };

      const groupChildren: Layer[] = [smartObjectLayer];
      const shadowOpacity = Math.min(
        1,
        Math.max(0, surf.finish?.shadowStrength ?? compSettings.shadowStrength)
      );
      const reflectionOpacity = Math.min(
        1,
        Math.max(0, surf.finish?.reflectionStrength ?? compSettings.reflectionStrength)
      );

      // Editable diffuse Shadows & Micro-Texture layer (Multiply, clipped cleanly to Smart Object)
      {
        groupChildren.push({
          name: `Shadows & Texture ${surf.label}`,
          blendMode: 'multiply',
          clipping: true,
          opacity: shadowOpacity,
          top: bounds.top,
          left: bounds.left,
          bottom: bounds.bottom,
          right: bounds.right,
          canvas: cropCanvasRegion(whitePlateCanvas, bounds.left, bounds.top, bounds.width, bounds.height),
        });
      }

      // Editable Specular Reflections & Glass Glare layer (Screen, clipped cleanly to Smart Object)
      if (reflectionCanvas) {
        groupChildren.push({
          name: `Reflections & Glare ${surf.label}`,
          blendMode: 'screen',
          clipping: true,
          opacity: reflectionOpacity,
          top: bounds.top,
          left: bounds.left,
          bottom: bounds.bottom,
          right: bounds.right,
          canvas: cropCanvasRegion(reflectionCanvas, bounds.left, bounds.top, bounds.width, bounds.height),
        });
      }

      const maskImageData = buildSurfaceMaskImageData(
        maskRgba,
        outW,
        bounds,
        surf.id,
        multiFace,
        placements ? i : undefined
      );

      surfaceGroups.push({
        hidden: includeArtwork && !surf.elements.length,
        name: placements
          ? `Object ${placements[i].object} · ${part} ${surf.label}`
          : multiFace
            ? `Surface ${surf.label}`
            : 'Mockup Surface',
        opened: true,
        blendMode: 'normal',
        opacity: 1,
        mask: {
          top: bounds.top,
          left: bounds.left,
          bottom: bounds.bottom,
          right: bounds.right,
          defaultColor: 0,
          imageData: maskImageData,
        },
        children: groupChildren,
      });

      onProgress?.(Math.round(35 + ((i + 1) / outputs.length) * 35));
      await yieldExport();
    }

    // 4. Render top-level flattened composite preview (for macOS Quick Look / Photoshop Maximize Compatibility)
    // Ensure scene has placeholder/artwork bound on GPU renderer so composite matches PSD layers 1:1
    const previewScene: MockupScene = includeArtwork
      ? scene
      : {
          ...scene,
          // The template guide isn't illuminated artwork.
          compositing: { ...scene.compositing, emissiveBoost: 0 },
          surfaces: scene.surfaces.map((s) => ({
            ...s,
            // Treat placeholder canvas as active art in the composite preview if blank template was rendered
            elements:
              s.elements.length > 0
                ? s.elements
                : [
                    {
                      id: `placeholder-${s.id}`,
                      x: 0.5,
                      y: 0.5,
                      width: 1,
                      height: 1,
                      rotation: 0,
                      opacity: 1,
                      media: {
                        kind: 'image',
                        name: 'placeholder',
                        objectUrl: '',
                        width: 1024,
                        height: 1024,
                        mimeType: 'image/png',
                        blob: new Blob(),
                      },
                    },
                  ],
          })),
        };

    const renderFrame = async (frame: MockupScene) => {
      const canvas = await renderTiledWebGLToCanvas(gpuRenderer, tileCanvas, frame, outW, outH, {
        supersample: true,
      });
      if (frame.compositing.filmStrength > 0) {
        const developed = renderFilmCanvas(canvas, frame.compositing.filmStrength, frame.id);
        const ctx = canvas.getContext('2d')!;
        ctx.clearRect(0, 0, outW, outH);
        ctx.drawImage(developed, 0, 0);
      }
      return canvas;
    };
    const compositeCanvas = await renderFrame(previewScene);
    // Isolate the added light after focus and film, outside the surface groups.
    const withoutGlow = hasScreenGlow(previewScene)
      ? await renderFrame({ ...previewScene, compositing: { ...compSettings, emissiveBoost: 0 } })
      : undefined;

    onProgress?.(80);

    const references: Layer[] = [];
    if (opts.includeProcessedMaps) {
      const uv = await renderTiledWebGLToCanvas(gpuRenderer, tileCanvas, scene, outW, outH, {
        debugView: 15,
        supersample: false,
      });
      references.push(await processedMaps(scene, crop, maskRgba, whitePlateCanvas, reflectionCanvas, uv));
    } else {
      // Surface lighting layers already own their cropped pixels.
      whitePlateCanvas.width = 1;
      if (reflectionCanvas) reflectionCanvas.width = 1;
    }
    // Keep the native source available even for a tight crop or a smaller PSD.
    if (
      crop.x ||
      crop.y ||
      crop.w !== 1 ||
      crop.h !== 1 ||
      scene.masterWidth !== outW ||
      scene.masterHeight !== outH
    ) {
      const original: Layer = { name: 'Full source photo', hidden: true, canvas: basePhotoCanvas };
      await embedOriginalPhoto(original, scene, crop, outW, outH, linkedFiles);
      references.unshift(original);
    }
    onProgress?.(88);
    const match = await matchCanvas(basePhotoCanvas, surfaceGroups, compositeCanvas, isTransparent, withoutGlow);
    onProgress?.(100);
    const editable: Layer[] = [
      { name: 'Base photo', canvas: basePhotoCanvas, blendMode: 'normal' },
      ...surfaceGroups,
      ...match.corrections,
    ];
    const psd: Psd = {
      width: outW,
      height: outH,
      channels: isTransparent ? 4 : 3,
      bitsPerChannel: 8,
      colorMode: 3,
      canvas: compositeCanvas,
      linkedFiles,
      children: [
        ...references,
        ...(match.mask
          ? [
              {
                name: 'Isolated object · editable',
                blendMode: 'normal' as const,
                opened: true,
                mask: match.mask,
                children: editable,
              },
            ]
          : editable),
      ],
    };

    await compressLayers(psd.children!);
    return { psd, width: outW, height: outH };
  } finally {
    gpuRenderer.dispose();
    tileCanvas.getContext('webgl2')?.getExtension('WEBGL_lose_context')?.loseContext();
  }
}

/**
 * Split the developed frame into transmission (Multiply) and scattering (Screen).
 * These low-amplitude corrections preserve the underlying editable/shared Smart Objects;
 * there is deliberately no flattened photograph covering the artwork. The correction field
 * is captured at export, so Photoshop does not recompute highlight-dependent optics after edits.
 */
export function buildFilmPsdLayers(
  base: HTMLCanvasElement,
  developed: HTMLCanvasElement,
  strength: number
): Layer {
  const w = base.width,
    h = base.height;
  const source = base.getContext('2d')!.getImageData(0, 0, w, h).data;
  const result = developed.getContext('2d')!.getImageData(0, 0, w, h).data;
  const density = new ImageData(w, h),
    scatter = new ImageData(w, h);
  for (let p = 0; p < source.length; p += 4) {
    for (let c = 0; c < 3; c++) {
      const original = source[p + c] / 255,
        target = result[p + c] / 255;
      const transmission = target < original ? target / Math.max(1 / 255, original) : 1;
      const transmitted = original * transmission;
      density.data[p + c] = Math.round(transmission * 255);
      scatter.data[p + c] = Math.round(
        Math.max(0, (target - transmitted) / Math.max(1 / 255, 1 - transmitted)) * 255
      );
    }
    density.data[p + 3] = source[p + 3];
    scatter.data[p + 3] = result[p + 3];
  }
  // Explicit bounds let offsetLayer center both corrections with their photograph.
  const bounds = { left: 0, top: 0, right: w, bottom: h };
  return {
    name: `Film Simulation · ${Math.round(strength * 100)}%`,
    opened: false,
    blendMode: 'pass through',
    opacity: 1,
    children: [
      { ...bounds, name: 'Emulsion density & grain', blendMode: 'multiply', opacity: 1, imageData: density },
      { ...bounds, name: 'Halation, bloom & optics', blendMode: 'screen', opacity: 1, imageData: scatter },
    ],
  };
}

export function offsetLayer(layer: Layer, dx: number, dy: number): Layer {
  const next = { ...layer };
  // Full-frame raster layers omit their origin when exported as a single photo.
  if (next.canvas || next.imageData || next.rawData) {
    next.left ??= 0;
    next.top ??= 0;
  }
  if (next.left !== undefined) next.left += dx;
  if (next.right !== undefined) next.right += dx;
  if (next.top !== undefined) next.top += dy;
  if (next.bottom !== undefined) next.bottom += dy;
  if (next.mask)
    next.mask = {
      ...next.mask,
      left: (next.mask.left ?? 0) + dx,
      right: (next.mask.right ?? 0) + dx,
      top: (next.mask.top ?? 0) + dy,
      bottom: (next.mask.bottom ?? 0) + dy,
    };
  if (next.placedLayer) {
    const transform = next.placedLayer.transform.map((v, i) => v + (i % 2 ? dy : dx));
    next.placedLayer = { ...next.placedLayer, transform, nonAffineTransform: transform };
  }
  if (next.children) next.children = next.children.map((child) => offsetLayer(child, dx, dy));
  return next;
}

// Large raster layers already have native ZIP channels. Only ask ag-psd to
// DEFLATE the remaining masks in a worker. The composite stays Photoshop RLE.
async function encodePsd(psd: Psd) {
  if (typeof document !== 'undefined') return writePsdUint8Array(psd, { compress: false, generateThumbnail: true });
  // OffscreenCanvas has no synchronous toDataURL. Supply the same 160px JPEG thumbnail directly.
  const scale = 160 / Math.max(psd.width, psd.height);
  const width = Math.max(1, Math.floor(psd.width * scale));
  const height = Math.max(1, Math.floor(psd.height * scale));
  const thumb = new OffscreenCanvas(width, height);
  const context = thumb.getContext('2d')!;
  context.scale(scale, scale);
  context.drawImage(psd.canvas!, 0, 0);
  const jpeg = await thumb.convertToBlob({ type: 'image/jpeg', quality: 1 });
  const thumbnailRaw = { width, height, data: new Uint8Array(await jpeg.arrayBuffer()) };
  return writePsdUint8Array({ ...psd, imageResources: { ...psd.imageResources, thumbnailRaw } }, { compress: true });
}

export async function exportLayeredMockupPsd(
  opts: PsdExportOptions & { scenes?: MockupScene[] }
): Promise<PsdExportResult> {
  const scenes = opts.scenes?.length ? opts.scenes : [opts.scene];
  const sizes = scenes.map(scene => imageExportSize(scene, opts.maxDimension ?? 4096));
  const activeIndex = Math.max(0, scenes.findIndex((s) => s.id === opts.scene.id));
  const shared = new Map<string, SharedSmartObject>();
  const documents: Awaited<ReturnType<typeof buildScenePsd>>[] = [];
  for (let i = 0; i < scenes.length; i++) {
    documents.push(
      await buildScenePsd(
        {
          ...opts,
          scene: scenes[i],
          onProgress: (p) => opts.onProgress?.(Math.round(((i + p / 100) / scenes.length) * 90)),
        },
        sizes[i],
        shared
      )
    );
    // Only the selected photo contributes to the document preview.
    if (i !== activeIndex) documents[i].psd.canvas!.width = 1;
    await yieldExport();
  }
  for (const design of shared.values()) design.canvas.width = 1;
  const { width, height } = documentSize(sizes);
  const active = documents[activeIndex];
  const composite = documents.length === 1 ? active.psd.canvas! : makeCanvas(width, height);
  if (documents.length > 1)
    composite
      .getContext('2d')!
      .drawImage(
        active.psd.canvas!,
        Math.floor((width - active.width) / 2),
        Math.floor((height - active.height) / 2)
      );
  const links = new Map<string, LinkedFile>();
  documents.forEach((d) => d.psd.linkedFiles?.forEach((f) => links.set(f.id, f)));
  const psd: Psd = {
    width,
    height,
    channels: 4,
    bitsPerChannel: 8,
    colorMode: 3,
    canvas: composite,
    linkedFiles: [...links.values()],
    children: documents.map((document, i) => ({
      name: `Image ${i + 1}`,
      opened: i === activeIndex,
      hidden: i !== activeIndex,
      blendMode: 'normal',
      opacity: 1,
      children: document.psd.children!.map((layer) =>
        offsetLayer(layer, Math.floor((width - document.width) / 2), Math.floor((height - document.height) / 2))
      ),
    })),
  };
  const bytes = await encodePsd(psd);
  if (bytes.byteLength >= 2 ** 31)
    throw new Error('The document exceeds the standard PSD size limit. Choose a smaller export resolution.');
  opts.onProgress?.(100);
  return {
    // ag-psd returns a view into a larger buffer with unused capacity.
    blob: new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'image/vnd.adobe.photoshop' }),
    width,
    height,
    surfaceCount: shared.size,
  };
}

// Only replace pixels after compositing. A base layer and a hidden source
// layer may share a canvas but still need their own bounds and edit metadata.
async function compressLayers(layers: Layer[], cache = new WeakMap<HTMLCanvasElement, Layer>()) {
  if (typeof CompressionStream === 'undefined') return;
  for (const layer of layers) {
    if (layer.children) await compressLayers(layer.children, cache);
    const canvas = layer.canvas;
    if (!canvas || layer.mask || layer.realMask || layer.rawData) continue;
    const pixels = cache.get(canvas) ?? await compressedLayer('', canvas);
    if (!pixels.rawData) continue;
    cache.set(canvas, pixels);
    layer.left ??= 0;
    layer.top ??= 0;
    layer.right ??= layer.left + pixels.right!;
    layer.bottom ??= layer.top + pixels.bottom!;
    layer.rawData = pixels.rawData;
    delete layer.canvas;
  }
}

// Read each strip only once and split it into the four planar PSD channels.
async function compressedLayer(name: string, canvas: HTMLCanvasElement): Promise<Layer> {
  const { width, height } = canvas;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  if (typeof CompressionStream === 'undefined') return { name, canvas };
  const streams = ([0, 1, 2, -1] as const).map((id) => {
    const stream = new CompressionStream('deflate');
    const bytes = new Response(stream.readable).arrayBuffer();
    return { id, bytes, writer: stream.writable.getWriter() };
  });
  for (let y = 0; y < height; y += 128) {
    const rows = Math.min(height - y, 128);
    const src = ctx.getImageData(0, y, width, rows).data;
    await Promise.all(streams.map(({ writer }, channel) => {
      const plane = new Uint8Array(width * rows);
      for (let i = 0; i < plane.length; i++) plane[i] = src[i * 4 + channel];
      return writer.write(plane);
    }));
  }
  const channels = await Promise.all(
    streams.map(async ({ id, bytes, writer }) => {
      await writer.close();
      return { id, compression: 2 as const, data: new Uint8Array(await bytes) };
    })
  );
  return {
    name,
    left: 0,
    top: 0,
    right: width,
    bottom: height,
    rawData: { colorMode: 3, bitsPerChannel: 8, large: false, channels },
  };
}

async function embedOriginalPhoto(
  layer: Layer,
  scene: MockupScene,
  crop: CropState,
  w: number,
  h: number,
  links: LinkedFile[]
) {
  const id = makeGuid();
  const png = await imagePixels(scene.layers.masterBlob);
  links.push({
    id,
    type: 'PNG ',
    creator: '8BIM',
    name: 'Photo.png',
    data: new Uint8Array(await png.arrayBuffer()),
  });
  const x = (-crop.x * w) / crop.w,
    y = (-crop.y * h) / crop.h,
    r = x + w / crop.w,
    b = y + h / crop.h;
  const transform = [x, y, r, y, r, b, x, b];
  layer.placedLayer = {
    id,
    placed: makeGuid(),
    type: 'raster',
    width: scene.masterWidth,
    height: scene.masterHeight,
    transform,
    nonAffineTransform: transform,
    resolution: { value: 72, units: 'Density' },
  };
}

async function processedMaps(
  scene: MockupScene,
  crop: CropState,
  rgba: Uint8ClampedArray,
  white: HTMLCanvasElement,
  glare: HTMLCanvasElement | null,
  uv: HTMLCanvasElement
): Promise<Layer> {
  const { width: w, height: h } = white;
  const processed: Layer[] = [];
  async function add(title: string, canvas: HTMLCanvasElement) {
    const layer = await compressedLayer(title, canvas);
    processed.push(layer);
    if (!layer.canvas) canvas.width = 1;
    await yieldExport();
  }
  const { occlusionBlob, depthBlob, objectMaskBlob } = scene.layers;
  if (occlusionBlob) await add('Occlusions', await renderCroppedBlobToCanvas(occlusionBlob, crop, w, h, false));
  if (depthBlob) await add('Depth', await renderCroppedBlobToCanvas(depthBlob, crop, w, h));
  const mask = makeCanvas(w, h),
    ctx = mask.getContext('2d')!;
  for (let y = 0; y < h; y += 128) {
    const rows = ctx.createImageData(w, Math.min(128, h - y));
    for (let k = 0; k < rows.data.length; k += 4) {
      const alpha = rgba[y * w * 4 + k + 3];
      rows.data[k] = rows.data[k + 1] = rows.data[k + 2] = alpha;
      rows.data[k + 3] = 255;
    }
    ctx.putImageData(rows, 0, y);
  }
  await add('Coverage', mask);
  await add('UV · R = U, G = V', uv);
  if (objectMaskBlob) await add('Object alpha', await renderCroppedBlobToCanvas(objectMaskBlob, crop, w, h));
  await add('Shadows & texture', white);
  if (glare) await add('Glare', glare);
  return { name: 'Processed maps', hidden: true, opened: false, children: processed };
}

/** Reproduce the editable PSD stack, then solve for residual optical effects.
 * Neutral blend layers leave the actual Smart Objects visible and editable.
 * The corrections describe this exposure and are intentionally switchable. */
async function matchCanvas(
  base: HTMLCanvasElement,
  groups: Layer[],
  target: HTMLCanvasElement,
  transparent: boolean,
  withoutGlow?: HTMLCanvasElement
) {
  const { width: w, height: h } = base;
  const stack = makeCanvas(w, h),
    ctx = stack.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(base, 0, 0);
  for (const group of groups) {
    if (group.hidden) continue;
    const [art, ...effects] = group.children!;
    const x = art.left!,
      y = art.top!,
      width = art.canvas!.width,
      height = art.canvas!.height;
    const comp = makeCanvas(width, height),
      c = comp.getContext('2d')!;
    // A clipping group changes RGB only; transparency belongs to the design.
    const mask = group.mask!.imageData!.data;
    for (let row = 0; row < height; row += 128) {
      const lines = Math.min(128, height - row);
      const pixels = art.canvas!.getContext('2d')!.getImageData(0, row, width, lines);
      for (const layer of effects) {
        const effect = layer.canvas!.getContext('2d')!.getImageData(0, row, width, lines);
        const opacity = Math.round((layer.opacity ?? 1) * 255) / 255;
        for (let k = 0; k < pixels.data.length; k += 4) {
          const weight = (opacity * effect.data[k + 3]) / 255;
          for (let channel = k; channel < k + 3; channel++) {
            const a = pixels.data[channel],
              b = effect.data[channel] / 255;
            pixels.data[channel] =
              layer.blendMode === 'screen' ? a + (255 - a) * b * weight : a * (1 - weight + weight * b);
          }
        }
      }
      for (let k = 3; k < pixels.data.length; k += 4)
        pixels.data[k] = (pixels.data[k] * mask[row * width * 4 + k - 3]) / 255;
      c.putImageData(pixels, 0, row);
    }
    ctx.drawImage(comp, x, y);
    comp.width = 1;
  }
  // Reuse the consumed stack and unlit rows for the density and glow layers.
  const output = target.getContext('2d')!;
  const glow = withoutGlow?.getContext('2d');
  const light = makeCanvas(w, h);
  const paint = light.getContext('2d')!;
  const matte = transparent ? makeCanvas(w, h) : undefined;
  const alpha = matte?.getContext('2d');
  let hasDensity = false, hasLight = false, hasGlow = false;
  for (let y = 0; y < h; y += 128) {
    const lines = Math.min(h - y, 128);
    const density = ctx.getImageData(0, y, w, lines);
    const optics = output.getImageData(0, y, w, lines);
    const unlit = glow?.getImageData(0, y, w, lines);
    const maskRows = alpha?.createImageData(w, lines);
    const src = density.data, dst = optics.data, mask = maskRows?.data;
    for (let k = 0; k < src.length; k += 4) {
      if (mask) {
        mask[k] = mask[k + 1] = mask[k + 2] = dst[k + 3];
        mask[k + 3] = 255;
      }
      for (let c = k; c < k + 3; c++) {
        const a = src[c];
        // Solve Screen(base, layer) = target for the extra light only.
        const b = unlit ? Math.min(unlit.data[c], dst[c]) : dst[c];
        if (unlit) {
          if (dst[c] > b) hasGlow = true;
          unlit.data[c] = dst[c] > b ? (255 * (dst[c] - b)) / (255 - b) : 0;
        }
        if (b < a) hasDensity = true;
        if (b > a) hasLight = true;
        src[c] = b < a ? (255 * b) / a : 255;
        dst[c] = b > a ? (255 * (b - a)) / (255 - a) : 0;
      }
      src[k + 3] = dst[k + 3] = 255;
      if (unlit) unlit.data[k + 3] = 255;
    }
    if (maskRows) alpha!.putImageData(maskRows, 0, y);
    if (unlit) glow!.putImageData(unlit, 0, y);
    ctx.putImageData(density, 0, y);
    paint.putImageData(optics, 0, y);
  }
  const corrections: Layer[] = [];
  for (const [changed, name, blendMode, canvas] of [
    [hasDensity, 'Density & ink', 'multiply', stack],
    [hasLight, 'Light & optics', 'screen', light],
    [hasGlow, 'Screen Glow', 'screen', withoutGlow],
  ] as const) {
    if (!canvas) continue;
    if (!changed) {
      canvas.width = 1;
      continue;
    }
    const field = await compressedLayer(name, canvas);
    corrections.push({ ...field, blendMode });
    if (!field.canvas) canvas.width = 1;
  }
  const mask = matte ? { top: 0, left: 0, right: w, bottom: h, defaultColor: 0, canvas: matte } : undefined;
  return {
    mask,
    corrections: corrections.length
      ? [
          {
            name: 'Canvas finish · captured effects',
            opened: false,
            blendMode: 'pass through' as const,
            children: corrections,
          },
        ]
      : [],
  };
}
