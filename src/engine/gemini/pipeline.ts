import { calibrateBox } from '../three/boxGeometry';
import { pageLayout } from '../flatNet';
import { DEFAULT_FILM_STRENGTH } from '../gpu/FilmSimulation';
import { buildRegionPrompt, decodeRegions, readPrintMask, readSavedRegionMask } from './segmentation';
import { decodeDepth, decodeNormals, objectAlpha, gray, savedSurfaceGrid } from './perception';
import { blankTemplate, cutoutPhoto } from './template';
import { MAP_KEYS, RESOLUTION_PIXELS, type MapKey, type MapResolution, type Perception } from '../../types/mockup';
import { normalizeAnalysis, solvePatches, splitArtboards } from './placementMasks';
import { packPlacementMask } from './placementGeometry';
import { analyzeMockupStructureJson, MapRejection, requestMap, generateNanoBananaImage, upscaleNanoBananaAsync } from './client';
import { mapNames } from '../layers';
import { DEFAULT_MASK_OFFSET, MAX_MASK_OFFSET } from '../maskOffset';
import { subjectFromAnalysis } from '../progressSubject';
import {
  buildBlackPlatePrompt,
  buildContactSheetPrompt,
  buildMasterRefinementPrompt,
  buildMetricDepthPrompt,
  buildObjectCutoutMaskPrompt,
  buildPrintableMaskPrompt,
  buildStructureAnalysisPrompt,
  buildSurfaceNormalsPrompt,
  buildWhitePlatePrompt,
  type StructuralAnalysis,
} from './prompts';
import { blobToImageBitmap, blobToRgba, encodeBitmap, imagePixels, loadImageDimensions, resizeBlobToMatch, rgbaToBlob, sliceBlobRects } from '../imageUtils';
import { wasmEngine } from '../wasm/client';
import type {
  AspectRatioOption,
  MockupScene,
  MockupSurface,
  ProgressInfo,
  TargetResolution,
  VariationTile,
} from '../../types/mockup';

type Rect = { x: number; y: number; w: number; h: number };
type Framing = AspectRatioOption | { width: number; height: number };
function centerCrop(rect: Rect, framing: Framing): Rect {
  const [a, b] = typeof framing === 'string' ? framing.split(':').map(Number) : [framing.width, framing.height];
  const scale = Math.min(rect.w / a, rect.h / b);
  // Keep preset ratios exact. An arbitrary upload can have coprime dimensions,
  // so round to the nearest pixel instead of discarding a whole image multiple.
  const unit = typeof framing === 'string' ? Math.floor(scale) : scale;
  const w = Math.round(unit * a), h = Math.round(unit * b);
  if (!w || !h) throw new Error('A generated image was too small to frame. Try again.');
  return {
    x: rect.x + Math.floor((rect.w - w) / 2),
    y: rect.y + Math.floor((rect.h - h) / 2),
    w,
    h,
  };
}

// Some models round their output to a different canvas size. Leave correctly
// framed results untouched and trim overscan without stretching the image.
async function matchFraming(blob: Blob, framing: Framing): Promise<Blob> {
  const bitmap = await createImageBitmap(blob);
  try {
    const { width: w, height: h } = bitmap;
    const crop = centerCrop({ x: 0, y: 0, w, h }, framing);
    if (crop.w === w && crop.h === h) return blob;
    const canvas = new OffscreenCanvas(crop.w, crop.h);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Could not frame the generated image.');
    context.drawImage(bitmap, -crop.x, -crop.y);
    return await canvas.convertToBlob({ type: 'image/png' });
  } finally {
    bitmap.close();
  }
}

export async function generateVariations(opts: {
  apiKey: string;
  prompt: string;
  aspectRatio: AspectRatioOption;
  referenceImages?: Blob[];
  variationStrength?: number;
  onPreview?: (blob: Blob) => void;
  onProgress: (info: ProgressInfo) => void;
}): Promise<VariationTile[]> {
  opts.onProgress({
    percent: 12,
    label: 'Creating multiple previews',
    detail: 'Preparing 16 variations…',
  });

  const fullPrompt = buildContactSheetPrompt(
    opts.prompt,
    opts.aspectRatio,
    Boolean(opts.referenceImages?.length),
    opts.variationStrength
  );

  // Ease the preview divider forward during long requests. Keep the final
  // stretch for the returned image and the actual cropping pass.
  let tickerPercent = 12;
  const ticker = window.setInterval(() => {
    tickerPercent += (78 - tickerPercent) * 0.025;
    opts.onProgress({
      percent: Math.round(tickerPercent),
      label: 'Creating multiple previews',
      detail: 'Generating 16 previews…',
    });
  }, 650);

  try {
    const res = await generateNanoBananaImage({
      apiKey: opts.apiKey,
      prompt: fullPrompt,
      referenceImages: opts.referenceImages?.slice(0, 6),
      aspectRatio: opts.aspectRatio,
      imageSize: '4K',
      background: 'opaque',
    });

    window.clearInterval(ticker);
    opts.onProgress({
      percent: 86,
      label: 'Cropping previews',
      detail: 'Cropping each preview to ' + opts.aspectRatio + '…',
    });

    const { rgba, width, height } = await blobToRgba(res.blob);
    const rects = await wasmEngine.detectGrid(rgba, width, height, 4, 4);
    const incomplete = 'Could not extract 16 previews. Try generating the sheet again.';
    if (rects.length !== 16 || rects.some((r) => r.x < 0 || r.y < 0 || r.x + r.w > width || r.y + r.h > height)) {
      throw new Error(incomplete);
    }
    const sliced = await sliceBlobRects(
      res.blob,
      rects.map((rect) => centerCrop(rect, opts.aspectRatio)),
      opts.onPreview
    );
    if (sliced.length !== 16) throw new Error(incomplete);

    opts.onProgress({
      percent: 100,
      label: '16 previews ready',
    });

    return sliced.map((tile, idx) => ({
      id: idx + 1,
      blob: tile.blob,
      url: URL.createObjectURL(tile.blob),
      width: tile.width,
      height: tile.height,
    }));
  } finally {
    window.clearInterval(ticker);
  }
}

function checkActive(active?: () => boolean) {
  if (active && !active()) throw new DOMException('Processing cancelled', 'AbortError');
}

// Leave room for base64 and prompt overhead in an inline image request.
const MAX_INLINE_IMAGE_BYTES = 13_500_000;

/** Cap working copies locally without enlarging small originals. */
export async function fitPreview(blob: Blob, resolution: '1K' | '2K') {
  const bitmap = await blobToImageBitmap(blob);
  const limit = RESOLUTION_PIXELS[resolution];
  try {
    if (Math.max(bitmap.width, bitmap.height) <= limit) return blob;
    return await encodeBitmap(bitmap, limit);
  } finally {
    bitmap.close();
  }
}

export async function prepareMaster(opts: {
  apiKey: string;
  source: { kind: 'variation'; blob: Blob; aspectRatio: AspectRatioOption } | { kind: 'upload'; blob: Blob };
  active?: () => boolean;
  resolution: TargetResolution;
  onPreview?: (blob: Blob) => void;
  onProgress: (info: ProgressInfo) => void;
}): Promise<Blob> {
  const { resolution, source } = opts;
  const { blob } = source;
  checkActive(opts.active);
  const framing = source.kind === 'variation' ? source.aspectRatio : await loadImageDimensions(blob);
  checkActive(opts.active);
  const nativeSide = typeof framing === 'string' ? 0 : Math.max(framing.width, framing.height);
  if (nativeSide === RESOLUTION_PIXELS[resolution]) return blob;
  if (nativeSide > RESOLUTION_PIXELS[resolution]) {
    return resolution === '1K' || resolution === '2K' ? fitPreview(blob, resolution) : blob;
  }

  // UPSCALE accepts only pixels. Recreate detail with a prompted image edit
  // at the requested size first, reserving the dedicated task for 8K.
  async function reconstruct() {
    opts.onProgress({ percent: 10, label: 'Refining\nthe scene' });
    const reference = source.kind === 'upload' ? await imagePixels(blob, RESOLUTION_PIXELS['4K']) : blob;
    checkActive(opts.active);
    const refined = await generateNanoBananaImage({
      apiKey: opts.apiKey,
      prompt: buildMasterRefinementPrompt(source.kind),
      referenceImages: [reference],
      aspectRatio: source.kind === 'variation' ? source.aspectRatio : undefined,
      imageSize: resolution === '8K' ? '4K' : resolution,
      background: 'opaque',
    });
    checkActive(opts.active);
    const framed = await matchFraming(refined.blob, framing);
    const result = resolution === '1K' || resolution === '2K' ? await fitPreview(framed, resolution) : framed;
    checkActive(opts.active);
    opts.onPreview?.(result);
    return result;
  }
  if (resolution !== '8K') return reconstruct();
  const upscaled = await upscaleNanoBananaAsync({
    apiKey: opts.apiKey,
    imageBlob: blob,
    // Keep the original as the resume key. Never reduce an existing 4K+ photo.
    prepareImage: async () => {
      const result = nativeSide >= RESOLUTION_PIXELS['4K']
        ? await imagePixels(blob, RESOLUTION_PIXELS['8K'])
        : await reconstruct();
      checkActive(opts.active);
      // Detailed 4K PNGs can exceed the inline budget. Keep their dimensions
      // and only compress the copy sent to the final pass.
      const input = result.size > MAX_INLINE_IMAGE_BYTES ? await reference(result, RESOLUTION_PIXELS['8K']) : result;
      checkActive(opts.active);
      opts.onProgress({ percent: 32, label: 'Building\nfine detail' });
      return input;
    },
    targetSize: resolution,
    onPollProgress: (sec) => {
      const pct = Math.min(54, 32 + Math.round(sec * 0.45));
      opts.onProgress({
        percent: pct,
        label: 'Building\nfine detail',
      });
    },
  });

  checkActive(opts.active);
  return matchFraming(upscaled, framing);
}

// Only the local layer pass uses this queue. All Google requests run before
// it, and the single WASM worker only needs one scene's decoded maps in RAM.
let layerTail = Promise.resolve();
function assembleLayers(build: () => Promise<MockupScene>) {
  const scene = layerTail.then(build);
  layerTail = scene.then(
    () => {},
    () => {}
  );
  return scene;
}

export const mapPrompts = {
  mask: buildPrintableMaskPrompt,
  regions: buildRegionPrompt,
  cutout: buildObjectCutoutMaskPrompt,
  normals: buildSurfaceNormalsPrompt,
  depth: buildMetricDepthPrompt,
  white: buildWhitePlatePrompt,
  black: buildBlackPlatePrompt,
};
async function reference(master: Blob, limit = 2048) {
  const bitmap = await blobToImageBitmap(master);
  try {
    return await encodeBitmap(bitmap, limit, 'reference');
  } finally {
    bitmap.close();
  }
}

const isMaskMap = (kind: MapKey) => kind === 'mask' || kind === 'cutout' || kind === 'regions';

const referenceLimit = (target?: TargetResolution) => target === '1K' ? 1024 : 2048;

function mapSize(kind: MapKey, longestSide: number, target?: TargetResolution): MapResolution {
  if (target === '1K' || target === '2K') return target;
  return isMaskMap(kind) && longestSide > 2048 ? '4K' : '2K';
}

async function maskReference(master: Blob, small: Blob, target?: TargetResolution) {
  if (target === '1K' || target === '2K') return small;
  const { width, height } = await loadImageDimensions(master);
  if (Math.max(width, height) <= 2048) return small;
  const bitmap = await blobToImageBitmap(master);
  try {
    for (const limit of [4096, 3072, 2560]) {
      const candidate = await encodeBitmap(bitmap, limit, 'reference');
      if (candidate.size <= MAX_INLINE_IMAGE_BYTES) return candidate;
    }
    return small;
  } finally {
    bitmap.close();
  }
}

// Transfer a slot directly to the oldest waiter, including after a failure.
function taskPool(capacity: number) {
  let active = 0;
  const pending: Array<() => void> = [];
  async function run<T>(task: () => Promise<T>, onWait?: () => void): Promise<T> {
    if (active < capacity) active++;
    else {
      onWait?.();
      await new Promise<void>(resolve => pending.push(resolve));
    }
    try {
      return await task();
    } finally {
      const next = pending.shift();
      if (next) next();
      else active--;
    }
  }
  return { run, get active() { return active; } };
}

// Bound decoded references separately from paid map requests. Regeneration
// shares the request limit, even when batches overlap or start at different times.
const photos = taskPool(3);
const mapRequests = taskPool(6);

// Remember a rejected pass until an explicit retry. A reference that Google
// accepted at a smaller size can be shared by the other passes on that photo.
const recoveryByMaster = new WeakMap<Blob, Partial<Record<MapKey, 'compact' | 'settings'>>>();
async function requestLayer(
  key: string, src: Blob, prompt: string, kind: MapKey, master: Blob, resolution: MapResolution,
  signal?: AbortSignal
) {
  const plan = recoveryByMaster.get(master) ?? {};
  recoveryByMaster.set(master, plan);
  const retry = plan[kind];
  let input = src;
  if (retry === 'compact') {
    const { width, height } = await loadImageDimensions(src);
    input = await reference(src, Math.min(2048, Math.ceil(Math.max(width, height) * .75)));
  }
  try {
    const result = await mapRequests.run(() =>
      requestMap(key, input, prompt, kind === 'mask', resolution, !!retry, signal)
    );
    if (retry === 'compact' && isMaskMap(kind)) {
      plan.regions = plan.mask = plan.cutout = 'compact';
    }
    return result;
  } catch (error) {
    signal?.throwIfAborted();
    let hint = '';
    if (error instanceof MapRejection) {
      if (!error.recovery) delete plan[kind];
      else if (retry === 'compact' || retry === error.recovery) {
        hint = ' Google also rejected the simplified request.';
      } else {
        plan[kind] = error.recovery;
        hint = error.recovery === 'compact'
          ? ` Retry uses a smaller reference with the same ${resolution} output.`
          : ' Retry uses simplified settings.';
      }
    }
    const message = error instanceof Error ? error.message : 'Map request failed.';
    throw new Error(`${mapNames[kind]} · ${resolution} — ${message}${hint}`);
  }
}

async function fetchLayer(
  key: string, src: Blob, analysis: StructuralAnalysis, kind: MapKey,
  master: Blob, options: { resolution?: TargetResolution; signal?: AbortSignal; onResponse?: (png: Blob) => void }
) {
  const a = await loadImageDimensions(src);
  // Input compression limits should never lower the requested output resolution.
  const size = isMaskMap(kind) && master !== src ? await loadImageDimensions(master) : a;
  const resolution = mapSize(kind, Math.max(size.width, size.height), options.resolution);
  const blob = await requestLayer(key, src, mapPrompts[kind](analysis), kind, master, resolution, options.signal);
  options.onResponse?.(blob);
  return validateLayer(a, analysis, kind, blob);
}

async function validateLayer(
  a: { width: number; height: number }, analysis: StructuralAnalysis, kind: MapKey, blob: Blob
) {
  const b = await loadImageDimensions(blob);
  if (Math.abs((a.width * b.height) / (a.height * b.width) - 1) > (isMaskMap(kind) ? 0.005 : 0.025)) {
    throw new Error(mapNames[kind] + ' framing differs from the photo.');
  }
  if (kind === 'regions') {
    const { rgba, width, height } = await blobToRgba(blob);
    const { labels } = decodeRegions(rgba, analysis.surfaceCount);
    const bounds = analysis.placements!.map(p => {
      // Reject missing, swapped and grossly displaced IDs before paying for further maps.
      const xs = p.corners.map((c) => c[0]),
        ys = p.corners.map((c) => c[1]);
      const x0 = ((Math.min(...xs) - 40) * width) / 1000,
        x1 = ((Math.max(...xs) + 40) * width) / 1000;
      const y0 = ((Math.min(...ys) - 40) * height) / 1000,
        y1 = ((Math.max(...ys) + 40) * height) / 1000;
      return { x0, y0, x1, y1, total: 0, inside: 0 };
    });
    // One pass over a 4K map, even when the photograph contains many faces.
    for (let k = 0; k < labels.length; k++) {
      if (!labels[k]) continue;
      const face = bounds[labels[k] - 1];
      face.total++;
      const x = k % width, y = k / width;
      if (x >= face.x0 && x <= face.x1 && y >= face.y0 && y <= face.y1) face.inside++;
    }
    bounds.forEach(({ inside, total }, i) => {
      if (inside < total * 0.7) throw new Error('Misaligned region ' + (i + 1) + '. Retry the surface map.');
    });
  }
  return blob;
}

/** Assemble maps returned by an external Nano Banana 3 tool without making any provider calls. */
export async function buildSceneFromMaps(
  masterBlob: Blob, structure: StructuralAnalysis, maps: Perception['maps']
): Promise<MockupScene> {
  if (!maps.regions || !maps.white) throw new Error('Both the surface map and the white plate are required.');
  const analysis = normalizeAnalysis(structure);
  const size = await loadImageDimensions(masterBlob);
  for (const kind of MAP_KEYS) {
    const blob = maps[kind];
    if (blob) await validateLayer(size, analysis, kind, blob);
  }
  const perception: Perception = { version: 1, analysis, maps: { ...maps }, errors: {} };
  return assembleLayers(() => assemble(masterBlob, perception));
}

// Retain successes during a batch retry only while its master is reachable.
const inProgress = new WeakMap<Blob, Perception>();
interface SceneRequest {
  batchSize?: number;
  resolution?: TargetResolution;
  subject?: ProgressInfo['subject'];
  apiKey: string;
  masterBlob: Blob;
  active?: () => boolean;
  signal?: AbortSignal;
  progressBase?: number;
  onPass?: (kind: MapKey, blob: Blob) => void;
  onProgress: (p: ProgressInfo) => void;
}

export function buildSceneFromPhoto(opts: SceneRequest): Promise<MockupScene> {
  return photos.run(() => prepareScene(opts), () => {
    opts.onProgress({ percent: opts.progressBase ?? 10, label: 'Waiting for maps', subject: opts.subject });
  });
}

async function prepareScene(opts: SceneRequest): Promise<MockupScene> {
  const { masterBlob, apiKey } = opts,
    base = opts.progressBase ?? 10;
  const active = () => !opts.signal?.aborted && (opts.active?.() ?? true);
  let subject = opts.subject;
  const progress = (n: number, label: string) =>
    opts.onProgress({ percent: Math.round(base + (100 - base) * n), label, subject });
  checkActive(active);
  progress(0.02, 'Identifying surfaces');
  const limit = referenceLimit(opts.resolution);
  const ref = await reference(masterBlob, limit);
  const request = { resolution: opts.resolution, signal: opts.signal };
  checkActive(active);
  async function identify(): Promise<Perception> {
    const cached = inProgress.get(masterBlob);
    if (cached && cached.resolution === opts.resolution) return cached;
    const analysis = normalizeAnalysis(
      await analyzeMockupStructureJson<StructuralAnalysis>({
        apiKey,
        imageBlob: ref,
        prompt: buildStructureAnalysisPrompt(),
      })
    );
    const perception: Perception = { version: 1, resolution: opts.resolution, analysis, maps: {}, errors: {} };
    inProgress.set(masterBlob, perception);
    return perception;
  }
  // Prepare the large local reference during analysis.
  // If the browser cannot allocate the larger canvas, reuse the smaller
  // reference. Never strand an in-flight analysis or request it a second time.
  const [perception, detail] = await Promise.all([identify(), maskReference(masterBlob, ref, opts.resolution).catch(() => ref)]);
  const { analysis, maps, errors } = perception;
  subject = subjectFromAnalysis(analysis, subject);
  checkActive(active);
  progress(0.12, 'Separating surfaces');
  const regions = maps.regions ??= await fetchLayer(apiKey, detail, analysis, 'regions', masterBlob, {
    ...request,
    onResponse: () => progress(0.17, 'Checking surfaces'),
  });
  checkActive(active);
  opts.onPass?.('regions', regions);

  type OptionalMap = Exclude<MapKey, 'regions' | 'mask'>;
  async function collectOptional(kind: OptionalMap, source: Blob) {
    if (maps[kind]) return;
    try {
      maps[kind] = await fetchLayer(apiKey, source, analysis, kind, masterBlob, request);
      delete errors[kind];
    } catch (error) {
      errors[kind] = error instanceof Error ? error.message.slice(0, 160) : 'Map unavailable.';
    }
  }

  // Surface IDs provide coverage. Only an explicit action in Layers sends
  // a separate alpha request. Keep full-size mask work in the assembly queue.
  progress(0.21, maps.white ? 'Preparing maps' : 'Cleaning surfaces');
  await collectOptional('white', ref);
  checkActive(active);
  const plate = errors.white ? undefined : maps.white;
  if (plate) opts.onPass?.('white', plate);
  progress(0.34, 'Preparing maps');
  // Never send printed pixels back as a substitute for the clean reference.
  const clean = plate ? await reference(plate, limit)
    : await blankTemplate(ref, await readNativeMask(regions, undefined, analysis.surfaceCount));
  const glossy =
    analysis.hasSpecularGlare ||
    analysis.placements!.some((p) => ['metallic', 'glass_screen', 'ceramic'].includes(p.material!));
  const requests: OptionalMap[] = ['cutout', 'normals', 'depth'];
  if (glossy && plate) requests.splice(1, 0, 'black');
  else if (glossy) errors.black = 'Generate the white plate before extracting reflections.';

  let completed = 0;
  // Follow the oldest outstanding map even when responses arrive out of order.
  const running = new Set<MapKey>();
  const mapStages: Partial<Record<MapKey, string>> = {
    cutout: 'Tracing the cutout', normals: 'Mapping surface angles',
    depth: 'Mapping depth', black: 'Isolating reflections',
  };
  function reportMaps() {
    const [first] = running;
    progress(0.34 + completed * 0.09, mapStages[first] ?? 'Preparing maps');
  }
  async function worker() {
    while (requests.length && active()) {
      const k = requests.shift()!;
      if (maps[k]) continue;
      running.add(k);
      if (running.size === 1) reportMaps();
      await collectOptional(k, clean);
      if (!active()) return;
      if (maps[k] && k !== 'cutout') opts.onPass?.(k, maps[k]);
      running.delete(k);
      completed++;
      reportMaps();
    }
  }
  const batchSize = opts.batchSize ?? photos.active;
  const workers = batchSize >= 3 ? 2 : batchSize === 2 ? 3 : 4;
  await Promise.all(Array.from({ length: Math.min(workers, requests.length) }, worker));
  checkActive(active);
  progress(0.72, 'Creating print mask');
  const result = await assembleLayers(() => assemble(masterBlob, perception, undefined, active, () =>
    progress(0.78, 'Fitting the projection')
  ));
  if (active()) {
    const cutout = result.layers.perception?.maps.cutout;
    if (cutout) opts.onPass?.('cutout', cutout);
    opts.onPass?.('mask', result.layers.maskBlob);
  }
  inProgress.delete(masterBlob);
  progress(1, 'Ready');
  return result;
}

function preserveEdits(s: MockupSurface, old?: MockupScene): MockupSurface {
  const before = old?.surfaces.find((b) => b.artworkKey === s.artworkKey);
  if (!before) return s;
  const placements = s.placements!.map((p) => {
    const saved = before.placements?.find((x) => x.region === p.region);
    if (!saved) return p;
    const moved = JSON.stringify(saved.corners) !== JSON.stringify(saved.originalCorners);
    return {
      ...p,
      interval: saved.interval,
      strength: saved.strength,
      ...(moved ? { corners: saved.corners, invHomography: saved.invHomography } : {}),
    };
  });
  return {
    ...before,
    bbox: s.bbox,
    areaRatio: s.areaRatio,
    placements,
    corners: placements[0].corners,
    originalCorners: placements[0].originalCorners,
    invHomography: placements[0].invHomography,
  };
}

async function readNativeMask(regions: Blob, mask: Blob | undefined, count: number) {
  const { rgba, width, height } = await blobToRgba(mask ?? regions);
  const ids = mask ? await resizeBlobToMatch(regions, width, height, false) : rgba;
  const { labels, blocked } = decodeRegions(ids, count);
  const pixels = mask ? readPrintMask(rgba, labels, blocked, width, count) : readSavedRegionMask(ids, labels, count);
  return { ...pixels, width, height, labels, blocked };
}

// Geometry, shading and depth work on a smaller grid. This copy is never
// written back into the render mask or into the original model response.
function projectionGrid(native: Awaited<ReturnType<typeof readNativeMask>>, w: number, h: number) {
  const alpha = new Uint8Array(w * h), labels = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = Math.floor((y + .5) * native.height / h) * native.width;
    for (let x = 0; x < w; x++) {
      const j = row + Math.floor((x + .5) * native.width / w);
      const i = y * w + x;
      alpha[i] = native.alpha[j];
      if (alpha[i] >= 128) labels[i] = native.owners[j];
    }
  }
  return { labels, alpha };
}

// Carry the nearest surface illumination under expanded coverage and the
// shader's texture taps. Surrounding background pixels are not material.
function extendLighting(shading: Uint8Array, alpha: Uint8Array, w: number, radius: number) {
  const pixels = new Uint32Array(shading.buffer, shading.byteOffset, alpha.length);
  const filled = alpha.slice();
  let edge: number[] = [];
  for (let i = 0; i < alpha.length; i++) {
    if (alpha[i] < 128) {
      pixels[i] = 0xffffffff;
      continue;
    }
    const x = i % w;
    if (alpha[i - w] < 128 || alpha[i + w] < 128 ||
        (x > 0 && alpha[i - 1] < 128) || (x + 1 < w && alpha[i + 1] < 128)) edge.push(i);
  }

  // Expand one ring at a time. Each new pixel inherits one complete RGB sample.
  for (let step = 0; step < radius && edge.length; step++) {
    const next: number[] = [];
    for (const i of edge) {
      const x = i % w;
      const left = x > 0 ? -1 : 0;
      const right = x + 1 < w ? 1 : 0;
      for (let row = i - w; row <= i + w; row += w) {
        for (let j = row + left; j <= row + right; j++) {
          if (j < 0 || j >= filled.length || filled[j] >= 128) continue;
          pixels[j] = pixels[i];
          filled[j] = 255;
          next.push(j);
        }
      }
    }
    edge = next;
  }
}

async function lightingFromPlates(
  white: Uint8Array | undefined, black: Uint8Array | undefined, alpha: Uint8Array,
  w: number, h: number, masterWidth: number
) {
  // A missing exposure must never substitute the printed photograph.
  const { shading, reflection } = white
    ? await wasmEngine.decomposeIntrinsic(white, black, alpha, w, h)
    : { shading: new Uint8Array(w * h*4).fill(255), reflection: new Uint8Array(w * h*4) };
  if (white) extendLighting(shading, alpha, w, Math.ceil(MAX_MASK_OFFSET * w / masterWidth) + 2);
  else for (let i = 3; i < reflection.length; i += 4) reflection[i] = 255;
  const whitePlateBlob = await rgbaToBlob(shading, w, h, 'image/png');
  const reflectionBlob = await rgbaToBlob(reflection, w, h, 'image/png');
  return { whitePlateBlob, reflectionBlob };
}

export async function rebuildLighting(scene: MockupScene): Promise<MockupScene> {
  const { perception, maskBlob, whitePlateBlob } = scene.layers;
  if (!perception?.maps.white || perception.errors.white) throw new Error('Generate the white plate first.');
  const { width: w, height: h } = await loadImageDimensions(whitePlateBlob);
  const { maps, errors } = perception;
  const mask = await resizeBlobToMatch(maskBlob, w, h, false);
  const alpha = new Uint8Array(w * h);
  for (let i = 0; i < alpha.length; i++) alpha[i] = mask[4 * i + 3];
  const white = await resizeBlobToMatch(perception.maps.white, w, h);
  const black = maps.black && !errors.black ? await resizeBlobToMatch(maps.black, w, h) : undefined;
  const lighting = await lightingFromPlates(white, black, alpha, w, h, scene.masterWidth);
  return { ...scene, layers: {
    ...scene.layers, ...lighting,
    whitePlateUrl: URL.createObjectURL(lighting.whitePlateBlob),
    reflectionUrl: URL.createObjectURL(lighting.reflectionBlob),
  } };
}

async function assemble(
  masterBlob: Blob,
  perception: Perception,
  previous?: MockupScene,
  active?: () => boolean,
  onMaskReady?: () => void
): Promise<MockupScene> {
  checkActive(active);
  const { analysis, maps, errors } = perception;
  const { width: W, height: H } = await loadImageDimensions(masterBlob);
  const scale = Math.min(1, referenceLimit(perception.resolution) / Math.max(W, H));
  const w = Math.max(1, Math.round(W * scale)), h = Math.max(1, Math.round(H * scale));
  const native = await readNativeMask(maps.regions!, maps.mask, analysis.surfaceCount);
  // Preserve every alpha byte from a dedicated mask, including in saved projects.
  if (!maps.mask) native.alpha = await wasmEngine.refineSurfaceAlpha(native.alpha, native.width);
  checkActive(active);
  onMaskReady?.();
  const { labels, alpha } = projectionGrid(native, w, h);
  const patches = await solvePatches(analysis.placements!);
  async function optional<T>(
    kind: MapKey,
    decode: (pixels: Uint8Array) => T | Promise<T>
  ): Promise<T | undefined> {
    const blob = maps[kind];
    if (!blob || errors[kind]) return;
    try {
      return await decode(await resizeBlobToMatch(blob, w, h));
    } catch (e) {
      errors[kind] = e instanceof Error ? e.message.slice(0, 160) : 'Invalid map.';
      return;
    }
  }
  let object: Awaited<ReturnType<typeof objectAlpha>> | undefined;
  const old = previous?.layers.perception;
  // A fresh response is an opaque color map. Projects retain a registered
  // RGBA photograph, so unrelated regenerations must read its alpha directly.
  const freshCutout = maps.cutout !== old?.maps.cutout;
  if (maps.cutout && !errors.cutout) {
    try {
      const raw = await blobToRgba(maps.cutout);
      object = await objectAlpha(raw.rgba, raw.width, raw.height, { labels, w, h },
        freshCutout ? 'product' : 'alpha', analysis);
    } catch (e) {
      errors.cutout = e instanceof Error ? e.message.slice(0, 160) : 'Invalid cutout.';
    }
  }
  const normals = await optional('normals', decodeNormals);
  const depth = await optional('depth', decodeDepth);
  const depthBlob = depth && (await rgbaToBlob(depth, w, h, 'image/png'));
  const masks = await wasmEngine.fitPlacements({ labels, patches }, w, h, normals, depth);
  let boards: MockupSurface[] = await splitArtboards(masks.surface, patches, masks.labels, w, h);
  previous?.surfaces.forEach((s, i) => {
    if (s.role === 'spread') boards = pageLayout(boards, i);
  });
  let surfaces = boards.map((s) => {
    if (s.material && s.material !== analysis.material) {
      const screen = s.material === 'glass_screen';
      s.finish = {
        shadowStrength: screen ? 0.32 : 1,
        reflectionStrength: screen || s.material === 'metallic' ? 1 : s.material === 'ceramic' ? 0.85 : 0.22,
        inkBleed:
          s.material === 'fabric'
            ? 0.32
            : s.material === 'kraft_cardboard'
              ? 0.28
              : s.material === 'matte_paper'
                ? 0.22
                : 0,
      };
    }
    return preserveEdits(s, previous);
  });
  if (analysis.geometryMode === 'multi_face_3d') surfaces = calibrateBox(surfaces, W, H);
  const order = new Uint8Array(analysis.surfaceCount + 1);
  surfaces.flatMap((s) => s.placements!).forEach((p, i) => { order[p.region! + 1] = i + 1; });
  const packed = packPlacementMask(native.owners, native.alpha, order);
  const maskBlob = await rgbaToBlob(packed, native.width, native.height, 'image/png');
  const white = await optional('white', (p) => p),
    black = await optional('black', (p) => p);
  const { whitePlateBlob: shadingBlob, reflectionBlob } = await lightingFromPlates(white, black, alpha, w, h, W);
  const occlusionBlob = await gray(native.blocked, native.width, native.height);
  checkActive(active);
  const plate = white ? maps.white : undefined;
  const template = plate ? 'white' : 'neutral';
  const reuse = old?.template === template && old.maps.white === maps.white && old.maps.regions === maps.regions
    && old.maps.mask === maps.mask && !freshCutout;
  const prepared = reuse ? masterBlob : await blankTemplate(masterBlob, native, plate, object?.objectMaskBlob);
  // Studio retries use the cleaned photo. Carry over compatible request
  // settings without retaining the original photo or resending it.
  const recovery = recoveryByMaster.get(masterBlob);
  if (!reuse && recovery) recoveryByMaster.set(prepared, { ...recovery });
  const palette = previous?.palette ?? await wasmEngine.extractAmbientPalette(await resizeBlobToMatch(prepared, w, h), w, h);
  checkActive(active);
  const material = analysis.material,
    screen = material === 'glass_screen';
  const objectMaskBlob = object?.objectMaskBlob,
    normalsBlob = errors.normals ? undefined : maps.normals;
  const savedMaps = { ...maps };
  if (freshCutout) {
    if (objectMaskBlob) savedMaps.cutout = await cutoutPhoto(prepared, objectMaskBlob);
    else delete savedMaps.cutout;
  }
  const url = (blob?: Blob) => (blob ? URL.createObjectURL(blob) : undefined);
  return {
    id: previous?.id ?? crypto.randomUUID(),
    name: previous?.name ?? 'studio-mockup',
    createdAt: previous?.createdAt ?? new Date().toISOString(),
    geometryMode: analysis.geometryMode,
    material,
    masterWidth: W,
    masterHeight: H,
    palette,
    surfaces,
    compositing: previous?.compositing ?? {
      shadowStrength: screen ? 0.32 : 1,
      reflectionStrength: black ? 1 : 0.22,
      displacementStrength: 1,
      emissiveBoost: surfaces.some((s) => s.material === 'glass_screen') ? 0.14 : 0,
      inkBleed:
        material === 'matte_paper'
          ? 0.22
          : material === 'kraft_cardboard'
            ? 0.28
            : material === 'fabric'
              ? 0.32
              : 0,
      dofStrength: 0,
      maskOffset: DEFAULT_MASK_OFFSET,
      filmStrength: DEFAULT_FILM_STRENGTH,
      artworkContrast: 1,
      artworkSaturation: 1,
      wrapOffsetU: 0,
      wrapSpan: 1,
    },
    crop: previous?.crop ?? { active: false, x: 0, y: 0, w: 1, h: 1, aspectLock: 'original' },
    transparentBg: !!previous?.transparentBg && !!object,
    layers: {
      masterBlob: prepared,
      masterUrl: reuse ? previous!.layers.masterUrl : URL.createObjectURL(prepared),
      perception: { ...perception, maps: savedMaps, template, maskSource: maps.mask ? 'mask' : 'regions' },
      occlusionBlob,
      whitePlateBlob: shadingBlob,
      whitePlateUrl: URL.createObjectURL(shadingBlob),
      reflectionBlob,
      reflectionUrl: url(reflectionBlob),
      maskBlob,
      maskUrl: URL.createObjectURL(maskBlob),
      objectMaskBlob,
      objectMaskUrl: url(objectMaskBlob),
      objectBbox: object?.objectBbox,
      normalsBlob,
      normalsUrl: url(normalsBlob),
      depthBlob,
      depthUrl: url(depthBlob),
      depthSource: depthBlob ? 'nano_banana_3' : undefined,
    },
  };
}

export async function regenerateMap(apiKey: string, scene: MockupScene, key: MapKey, onResponse?: (png: Blob) => void) {
  const current = scene.layers.perception;
  if (!current) throw new Error('This legacy project has no surface analysis.');
  const master = scene.layers.masterBlob;
  const usePlate = key === 'black' || key === 'normals' || key === 'depth';
  const clean = !current.errors.white && current.maps.white;
  if (key === 'black' && !clean) throw new Error('Generate the white plate first.');
  const { resolution } = current;
  const ref = await reference(usePlate && clean ? clean : master, referenceLimit(resolution));
  const blob = await fetchLayer(apiKey, isMaskMap(key) ? await maskReference(master, ref, resolution) : ref,
    current.analysis, key, master, { resolution, onResponse });
  return rebuildMappedScene(scene, current, { key, blob });
}

export async function useSavedSurfaceIds(scene: MockupScene) {
  const current = scene.layers.perception;
  if (!current?.maps.regions) throw new Error('This project has no saved surface IDs.');
  return rebuildMappedScene(scene, current);
}

async function rebuildMappedScene(
  scene: MockupScene,
  current: Perception,
  replacement?: { key: MapKey; blob: Blob }
) {
  const next = { ...current, maps: { ...current.maps }, errors: { ...current.errors } };
  if (replacement) {
    next.maps[replacement.key] = replacement.blob;
    delete next.errors[replacement.key];
  }
  const updated = await assembleLayers(() => assemble(scene.layers.masterBlob, next, scene));
  const failure = replacement && next.errors[replacement.key];
  if (failure || MAP_KEYS.some((key) => next.errors[key] && !current.errors[key])) {
    const { releaseSceneUrls } = await import('../project');
    releaseSceneUrls(updated, [scene]);
    throw new Error(failure ?? 'Map conflicts with existing layers. Previous layers retained.');
  }
  return updated;
}

export async function extractObjectCutoutForScene({ apiKey, scene }: { apiKey: string; scene: MockupScene }) {
  const master = scene.layers.masterBlob;
  const { resolution, analysis } = scene.layers.perception ?? {};
  const ref = await maskReference(master, await reference(master, referenceLimit(resolution)), resolution);
  const raw = await requestLayer(apiKey, ref, buildObjectCutoutMaskPrompt(analysis), 'cutout', master,
    mapSize('cutout', Math.max(scene.masterWidth, scene.masterHeight), resolution));
  const { rgba, width, height } = await blobToRgba(raw);
  const object = await objectAlpha(rgba, width, height, await savedSurfaceGrid(scene.layers.maskBlob), 'product', analysis);
  return { ...object, objectMaskUrl: URL.createObjectURL(object.objectMaskBlob) };
}
