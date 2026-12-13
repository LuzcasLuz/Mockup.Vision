import { pageLayout } from '../flatNet';
import { DEFAULT_FILM_STRENGTH } from '../gpu/FilmSimulation';
import { buildRegionPrompt, decodeRegions, readPrintMask, readSavedRegionMask } from './segmentation';
import { decodeDepth, decodeNormals, objectAlpha, gray } from './perception';
import { MAP_KEYS, type MapKey, type Perception } from '../../types/mockup';
import { normalizeAnalysis, solvePatches, splitArtboards } from './placementMasks';
import { packPlacementMask } from './placementGeometry';
import { analyzeMockupStructureJson, MapRejection, requestMap, generateNanoBananaImage, upscaleNanoBananaAsync } from './client';
import { mapNames } from '../layers';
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
import { blobToImageBitmap, blobToRgba, encodeBitmap, loadImageDimensions, resizeBlobToMatch, rgbaToBlob, sliceBlobRects } from '../imageUtils';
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
function centerCrop(rect: Rect, aspectRatio: AspectRatioOption): Rect {
  const [a, b] = aspectRatio.split(':').map(Number);
  const unit = Math.floor(Math.min(rect.w / a, rect.h / b));
  if (unit < 1) throw new Error('A generated image was too small to frame. Try again.');
  const w = unit * a,
    h = unit * b;
  return {
    x: rect.x + Math.floor((rect.w - w) / 2),
    y: rect.y + Math.floor((rect.h - h) / 2),
    w,
    h,
  };
}

// Some models round their output to a different canvas size. Leave correctly
// framed results untouched and trim overscan without stretching the image.
async function matchFraming(blob: Blob, aspectRatio: AspectRatioOption): Promise<Blob> {
  const bitmap = await createImageBitmap(blob);
  try {
    const { width: w, height: h } = bitmap;
    const crop = centerCrop({ x: 0, y: 0, w, h }, aspectRatio);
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

  // Smooth simulated progress ticker while awaiting API
  let tickerPercent = 14;
  const ticker = window.setInterval(() => {
    tickerPercent = Math.min(78, tickerPercent + (78 - tickerPercent) * 0.08);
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
      label: 'Creating multiple previews',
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
      label: 'Creating multiple previews',
      detail: '16 previews ready',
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

/**
 * Step 2 of Create flow:
 * Refine the chosen tile at clean photographic fidelity, then upscale to 4K or 8K.
 */
export async function realizeMasterFromVariation(opts: {
  apiKey: string;
  tileBlob: Blob;
  active?: () => boolean;
  aspectRatio: AspectRatioOption;
  resolution: TargetResolution;
  onPreview?: (blob: Blob) => void;
  onProgress: (info: ProgressInfo) => void;
}): Promise<Blob> {
  const upscaled = await upscaleNanoBananaAsync({
    apiKey: opts.apiKey,
    imageBlob: opts.tileBlob,
    // A retry with an accepted 8K job skips refinement as well as generation.
    prepareImage: async () => {
      opts.onProgress({ percent: 10, label: 'Refining\nthe scene' });
      const refined = await generateNanoBananaImage({
        apiKey: opts.apiKey,
        prompt: buildMasterRefinementPrompt(),
        referenceImages: [opts.tileBlob],
        aspectRatio: opts.aspectRatio,
        imageSize: '2K',
        background: 'opaque',
      });
      opts.onProgress({ percent: 32, label: 'Building\nfine detail' });
      const framed = await matchFraming(refined.blob, opts.aspectRatio);
      checkActive(opts.active);
      opts.onPreview?.(framed);
      return framed;
    },
    targetSize: opts.resolution,
    onPollProgress: (sec) => {
      const pct = Math.min(54, 32 + Math.round(sec * 0.45));
      opts.onProgress({
        percent: pct,
        label: 'Building\nfine detail',
      });
    },
  });

  checkActive(opts.active);
  return matchFraming(upscaled, opts.aspectRatio);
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

const prompts = {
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

// Leave room for base64 and prompt overhead in an inline image request.
async function maskReference(master: Blob, small: Blob) {
  const { width, height } = await loadImageDimensions(master);
  if (Math.max(width, height) <= 2048) return small;
  const bitmap = await blobToImageBitmap(master);
  try {
    for (const limit of [4096, 3072, 2560]) {
      const candidate = await encodeBitmap(bitmap, limit, 'reference');
      if (candidate.size <= 13_500_000) return candidate;
    }
    return small;
  } finally {
    bitmap.close();
  }
}

// Remember a rejected pass until an explicit retry. A reference that Google
// accepted at a smaller size can be shared by the other passes on that photo.
const recoveryByMaster = new WeakMap<Blob, Partial<Record<MapKey, 'compact' | 'settings'>>>();
async function requestLayer(
  key: string, src: Blob, prompt: string, kind: MapKey, master: Blob, resolution: '2K' | '4K',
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
    const result = await requestMap(key, input, prompt, kind === 'cutout' || kind === 'mask', resolution, !!retry, signal);
    if (retry === 'compact' && isMaskMap(kind)) {
      plan.regions = plan.mask = plan.cutout = 'compact';
    }
    return result;
  } catch (error) {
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
  master: Blob, options: { signal?: AbortSignal; onResponse?: (png: Blob) => void } = {}
) {
  const a = await loadImageDimensions(src);
  // Input compression limits should never lower the requested output resolution.
  const size = isMaskMap(kind) && master !== src ? await loadImageDimensions(master) : a;
  const resolution = isMaskMap(kind) && Math.max(size.width, size.height) > 2048 ? '4K' : '2K';
  const blob = await requestLayer(key, src, prompts[kind](analysis), kind, master, resolution, options.signal);
  options.onResponse?.(blob);
  const b = await loadImageDimensions(blob);
  if (Math.abs((a.width * b.height) / (a.height * b.width) - 1) > (isMaskMap(kind) ? 0.005 : 0.025))
    throw new Error('Map framing differs from the photo.');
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

// Retain successes during a batch retry only while its master is reachable.
const inProgress = new WeakMap<Blob, Perception>();
interface SceneRequest {
  apiKey: string;
  masterBlob: Blob;
  active?: () => boolean;
  signal?: AbortSignal;
  progressBase?: number;
  onPass?: (kind: MapKey, blob: Blob) => void;
  onProgress: (p: ProgressInfo) => void;
}

// Bound the number of references held in memory and avoid starting hundreds
// of paid map requests at once when preparing a large project.
let availableSlots = 3;
const pending: Array<() => void> = [];
export async function buildSceneFromPhoto(opts: SceneRequest): Promise<MockupScene> {
  if (availableSlots) availableSlots--;
  else await new Promise<void>((resolve) => pending.push(resolve));
  try {
    return await prepareScene(opts);
  } finally {
    const next = pending.shift();
    if (next) next();
    else availableSlots++;
  }
}

async function prepareScene(opts: SceneRequest): Promise<MockupScene> {
  const { masterBlob, apiKey, active } = opts,
    base = opts.progressBase ?? 10;
  const progress = (n: number, label: string) =>
    opts.onProgress({ percent: Math.round(base + (100 - base) * n), label });
  checkActive(active);
  progress(0.02, 'Identifying surfaces');
  const ref = await reference(masterBlob);
  checkActive(active);
  async function identify(): Promise<Perception> {
    const cached = inProgress.get(masterBlob);
    if (cached) return cached;
    const analysis = normalizeAnalysis(
      await analyzeMockupStructureJson<StructuralAnalysis>({
        apiKey,
        imageBlob: ref,
        prompt: buildStructureAnalysisPrompt(),
      })
    );
    const perception: Perception = { version: 1, analysis, maps: {}, errors: {} };
    inProgress.set(masterBlob, perception);
    return perception;
  }
  // Prepare the large local reference during analysis. Only request another
  // paid pass after the previous result has been validated.
  // If the browser cannot allocate the larger canvas, reuse the smaller
  // reference. Never strand an in-flight analysis or request it a second time.
  const [perception, detail] = await Promise.all([identify(), maskReference(masterBlob, ref).catch(() => ref)]);
  const { analysis, maps, errors } = perception;
  checkActive(active);
  progress(0.12, 'Separating surfaces');
  maps.regions ??= await fetchLayer(apiKey, detail, analysis, 'regions', masterBlob, {
    signal: opts.signal,
    onResponse: () => progress(0.17, 'Checking surfaces'),
  });
  checkActive(active);
  opts.onPass?.('regions', maps.regions);
  if (!maps.mask) {
    progress(0.19, 'Creating print mask');
    const mask = await fetchLayer(apiKey, detail, analysis, 'mask', masterBlob, {
      signal: opts.signal,
      onResponse: () => progress(0.23, 'Checking mask'),
    });
    // A rejected response must not poison the retry cache.
    await readNativeMask(maps.regions, mask, analysis.surfaceCount);
    maps.mask = mask;
  }
  checkActive(active);
  opts.onPass?.('mask', maps.mask);
  const glossy =
    analysis.hasSpecularGlare ||
    analysis.placements!.some((p) => ['metallic', 'glass_screen', 'ceramic'].includes(p.material!));
  const requests = MAP_KEYS.filter((k) => !maps[k] && (k !== 'black' || glossy));
  let completed = 0;
  progress(0.25, 'Preparing maps');
  async function collect() {
    while (requests.length) {
      if (active && !active()) return;
      const k = requests.shift()!;
      try {
        maps[k] = await fetchLayer(apiKey, isMaskMap(k) ? detail : ref, analysis, k, masterBlob, {
          signal: opts.signal,
        });
        delete errors[k];
        if (!active || active()) opts.onPass?.(k, maps[k]!);
      } catch (e) {
        errors[k] = e instanceof Error ? e.message.slice(0, 160) : 'Map unavailable.';
      }
      progress(0.25 + ++completed * 0.09, 'Preparing maps');
    }
  }
  await Promise.all([collect(), collect()]);
  checkActive(active);
  progress(0.75, 'Fitting the projection');
  const result = await assembleLayers(() => assemble(masterBlob, perception, undefined, active));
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
  return { ...pixels, width, height, blocked };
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

async function assemble(
  masterBlob: Blob,
  perception: Perception,
  previous?: MockupScene,
  active?: () => boolean
): Promise<MockupScene> {
  checkActive(active);
  const { analysis, maps, errors } = perception;
  const { rgba: guide, width: w, height: h, origWidth: W, origHeight: H } = await blobToRgba(masterBlob, 2048);
  const native = await readNativeMask(maps.regions!, maps.mask, analysis.surfaceCount);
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
  if (maps.cutout && !errors.cutout) {
    try {
      const raw = await blobToRgba(maps.cutout);
      object = await objectAlpha(raw.rgba, raw.width, raw.height, { labels, w, h });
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
  const surfaces = boards.map((s) => {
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
  const order = new Uint8Array(analysis.surfaceCount + 1);
  surfaces.flatMap((s) => s.placements!).forEach((p, i) => { order[p.region! + 1] = i + 1; });
  const packed = packPlacementMask(native.owners, native.alpha, order);
  const maskBlob = await rgbaToBlob(packed, native.width, native.height, 'image/png');
  const white = await optional('white', (p) => p),
    black = await optional('black', (p) => p);
  const { shading, reflection } = await wasmEngine.decomposeIntrinsic(white ?? guide, black, alpha, w, h, guide);
  // A diffuse white page adjacent to grass can look like a specular peak to
  // the local contrast filter. Bound glints by the observed black exposure.
  if (black)
    for (let i = 0; i < reflection.length; i += 4) {
      const support = Math.max(black[i], black[i + 1], black[i + 2]);
      for (let c = 0; c < 3; c++) reflection[i + c] = Math.min(reflection[i + c], Math.round(2.5 * support));
    }
  const shadingBlob = await rgbaToBlob(shading, w, h, 'image/png');
  const reflectionBlob = await rgbaToBlob(reflection, w, h, 'image/png');
  const occlusionBlob = await gray(native.blocked, native.width, native.height);
  checkActive(active);
  const palette = previous?.palette ?? (await wasmEngine.extractAmbientPalette(guide, w, h));
  checkActive(active);
  const material = analysis.material,
    screen = material === 'glass_screen';
  const objectMaskBlob = object?.objectMaskBlob,
    normalsBlob = errors.normals ? undefined : maps.normals;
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
      maskOffset: 0,
      filmStrength: DEFAULT_FILM_STRENGTH,
      artworkContrast: 1,
      artworkSaturation: 1,
      wrapOffsetU: 0,
      wrapSpan: 1,
    },
    crop: previous?.crop ?? { active: false, x: 0, y: 0, w: 1, h: 1, aspectLock: 'original' },
    transparentBg: !!previous?.transparentBg && !!object,
    layers: {
      masterBlob,
      masterUrl: previous?.layers.masterUrl ?? URL.createObjectURL(masterBlob),
      perception: { ...perception, maskSource: maps.mask ? 'mask' : 'regions' },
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
  const ref = await reference(master);
  const blob = await fetchLayer(apiKey, isMaskMap(key) ? await maskReference(master, ref) : ref,
    current.analysis, key, master, { onResponse });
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
  const ref = await maskReference(master, await reference(master));
  const raw = await requestLayer(apiKey, ref, buildObjectCutoutMaskPrompt(scene.layers.perception?.analysis), 'cutout', master,
    Math.max(scene.masterWidth, scene.masterHeight) > 2048 ? '4K' : '2K');
  const { rgba, width, height } = await blobToRgba(raw);
  const object = await objectAlpha(rgba, width, height);
  return { ...object, objectMaskUrl: URL.createObjectURL(object.objectMaskBlob) };
}
