import { projectField, readProjectJson } from './privacy';
import { maskOffsetPx } from './maskOffset';
import { MAP_KEYS, type Perception } from '../types/mockup';
import { normalizeAnalysis } from './gemini/placementMasks';
import { GRID, MAX_PLACEMENTS } from './placements';
import { MOCKUP_FILE_EXTENSION, safeFileName } from './fileName';
import { checkProjectSize, recoveryParts } from './projectLimits';
import { releaseSceneUrls } from './project';
import { wasmEngine } from './wasm/client';
import { blobToImageBitmap, encodeBitmap, imagePixels, createThumbnailBlob, loadImageDimensions, loadVideoMetadata } from './imageUtils';
import { createFittedCanvasElement } from './gpu/SurfaceCompositor';
import type {
  AmbientPalette,
  ArtworkPlacement,
  ArtworkMedia,
  CanvasElement,
  CompositingSettings,
  CropState,
  GeometryMode,
  MockupScene,
  MockupSurface,
  SurfaceMaterial,
} from '../types/mockup';

function validatePlacements(placements: ArtworkPlacement[]) {
  const vector = (v: number[], n: number) => Array.isArray(v) && v.length === n && v.every(Number.isFinite);
  const quad = (q: ArtworkPlacement['corners']) => Array.isArray(q) && q.length === 4 &&
    q.every(p => Number.isFinite(p?.x) && Number.isFinite(p?.y));
  if (!Array.isArray(placements) || !placements.length || placements.length > MAX_PLACEMENTS ||
      placements.some(p => !p || !Number.isInteger(p.object) || p.object < 1 ||
        !['fold','plane','cylinder'].includes(p.shape) || !quad(p.corners) || !quad(p.originalCorners) ||
        (p.interval!=null && (!vector(p.interval,2)||p.interval[0]<0||p.interval[1]>1||p.interval[0]>=p.interval[1])) ||
        (p.strength!=null && (!Number.isFinite(p.strength)||p.strength<0||p.strength>2)) ||
        !vector(p.bbox, 4) || !vector(p.invHomography, 9) ||
        (p.shape !== 'plane' || p.mesh != null) && !vector(p.mesh!, GRID * GRID * 2) && !vector(p.mesh!,33*33*2))) {
    throw new Error('Invalid artwork placements in this project.');
  }
}

interface MockupManifestV1 {
  version: 1;
  id: string;
  name: string;
  createdAt: string;
  geometryMode: GeometryMode;
  material: SurfaceMaterial;
  masterWidth: number;
  masterHeight: number;
  palette: AmbientPalette;
  cylindricalMeta?: MockupScene['cylindricalMeta'];
  uvFieldMeta?: { width: number; height: number };
  objectBbox?: [number, number, number, number];
  layersMime: {
    master: string;
    whitePlate: string;
    reflection?: string;
    mask: string;
    objectMask?: string;
    normals?: string;
    depth?: string;
  };
}

interface SerializedElement {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  opacity: number;
  fileName: string;
  originalName: string;
  kind: 'image' | 'video';
  mimeType: string;
}

interface MockupSceneFileV1 {
  perception?:Omit<Perception,'maps'>;
  compositing: CompositingSettings;
  crop: CropState;
  transparentBg?: boolean;
  surfaces: Array<
    Omit<MockupSurface, 'media' | 'elements'> & {
      elementsMeta?: SerializedElement[];
      mediaMeta?: {
        fileName: string;
        originalName: string;
        kind: 'image' | 'video';
        mimeType: string;
      };
    }
  >;
}

interface ArchiveOptions {
  name?: string;
  includeArtwork: boolean;
  /** PNG preview prepended to the ZIP for Finder. */
  previewPngBlob?: Blob;
  onProgress?: (percent: number) => void;
}

export async function exportMockupArchive(scene: MockupScene, options: ArchiveOptions) {
  const { blob, filename } = await packScene(scene, options, new WeakMap());
  return { blob, filename };
}

async function packScene(scene: MockupScene, options: ArchiveOptions, artwork: WeakMap<Blob, Blob>) {
  const safeName = safeFileName(options.name || scene.name || 'mockup');

  const enc = new TextEncoder();
  const entries: Array<{ name: string; data: Uint8Array }> = [];
  const toBytes = async (b: Blob) => new Uint8Array(await b.arrayBuffer());

  // Decode once for all three outputs. Re-encoding the master also strips appended legacy data.
  const bitmap = await blobToImageBitmap(scene.layers.masterBlob);
  options.onProgress?.(8);
  const [master, thumbBlob, preview] = await Promise.all([
    encodeBitmap(bitmap),
    encodeBitmap(bitmap, 512, { type: 'image/webp', quality: 0.88 }),
    options.previewPngBlob ?? encodeBitmap(bitmap, 1024, { type: 'image/png' }, 16),
  ]).finally(() => bitmap.close());
  options.onProgress?.(40);
  entries.push({ name: 'thumbnail.webp', data: await toBytes(thumbBlob) });

  entries.push({ name: 'layers/master.bin', data: await toBytes(master) });
  entries.push({ name: 'layers/white_plate.bin', data: await toBytes(scene.layers.whitePlateBlob) });
  entries.push({ name: 'layers/mask.png', data: await toBytes(scene.layers.maskBlob) });

  if (scene.layers.reflectionBlob) {
    entries.push({
      name: 'layers/reflection.bin',
      data: await toBytes(scene.layers.reflectionBlob),
    });
  }
  if (scene.layers.objectMaskBlob) {
    entries.push({
      name: 'layers/object_mask.png',
      data: await toBytes(scene.layers.objectMaskBlob),
    });
  }
  const perception=scene.layers.perception;
  if(scene.layers.occlusionBlob) entries.push({name:'layers/occlusion.png',data:await toBytes(scene.layers.occlusionBlob)});
  for(const k of MAP_KEYS) {
    const blob=perception?.maps[k];
    if(blob) entries.push({name:'perception/'+k+'.png',data:await toBytes(blob)});
  }
  if (scene.layers.normalsBlob && !perception?.maps.normals) {
    entries.push({ name: 'layers/normals.png', data: await toBytes(scene.layers.normalsBlob) });
  }
  if (scene.layers.depthBlob) {
    entries.push({ name: 'layers/depth.png', data: await toBytes(scene.layers.depthBlob) });
  }
  if (scene.layers.uvField) {
    const f32 = scene.layers.uvField.data;
    entries.push({
      name: 'layers/uv_field.f32',
      data: new Uint8Array(f32.buffer.slice(f32.byteOffset, f32.byteOffset + f32.byteLength)),
    });
  }

  options.onProgress?.(60);
  const elementCount = scene.surfaces.reduce((n, surface) => n + surface.elements.length, 0);
  let packed = 0;
  const serializedSurfaces: MockupSceneFileV1['surfaces'] = [];
  for (const surf of scene.surfaces) {
    const { media: _m, elements, ...rest } = surf;
    if (options.includeArtwork && elements.length > 0) {
      const elementsMeta: SerializedElement[] = [];
      for (let i = 0; i < elements.length; i++) {
        const el = elements[i];
        const fileName = `artwork/surface_${surf.label}_el_${i}.bin`;
        const source = el.media.blob;
        let media = source;
        if (el.media.kind === 'image') {
          media = artwork.get(source) ?? await imagePixels(source);
          artwork.set(source, media);
        }
        entries.push({ name: fileName, data: await toBytes(media) });
        packed++;
        options.onProgress?.(60 + 25 * packed / elementCount);
        elementsMeta.push({
          id: el.id,
          x: el.x,
          y: el.y,
          width: el.width,
          height: el.height,
          rotation: el.rotation,
          opacity: el.opacity,
          fileName,
          originalName: `Artwork ${i + 1}`,
          kind: el.media.kind,
          mimeType: media.type || el.media.mimeType,
        });
      }
      serializedSurfaces.push({ ...rest, elementsMeta });
    } else {
      serializedSurfaces.push({ ...rest });
    }
  }

  const manifest: MockupManifestV1 = {
    version: 1,
    id: scene.id,
    name: safeName,
    createdAt: scene.createdAt,
    geometryMode: scene.geometryMode,
    material: scene.material,
    masterWidth: scene.masterWidth,
    masterHeight: scene.masterHeight,
    palette: scene.palette,
    cylindricalMeta: scene.cylindricalMeta,
    uvFieldMeta: scene.layers.uvField
      ? { width: scene.layers.uvField.width, height: scene.layers.uvField.height }
      : undefined,
    objectBbox: scene.layers.objectBbox,
    layersMime: {
      master: master.type,
      whitePlate: scene.layers.whitePlateBlob.type || 'image/webp',
      reflection: scene.layers.reflectionBlob?.type,
      mask: scene.layers.maskBlob.type || 'image/png',
      objectMask: scene.layers.objectMaskBlob?.type,
      normals: scene.layers.normalsBlob?.type,
      depth: scene.layers.depthBlob?.type,
    },
  };

  const sceneFile: MockupSceneFileV1 = {
    perception:perception && {version:1,maskSource:perception.maskSource,analysis:perception.analysis,errors:perception.errors},
    compositing: scene.compositing,
    crop: { ...scene.crop, active: false },
    transparentBg: Boolean(scene.transparentBg),
    surfaces: serializedSurfaces,
  };

  entries.unshift(
    { name: 'manifest.json', data: enc.encode(JSON.stringify(manifest, projectField, 2)) },
    { name: 'scene.json', data: enc.encode(JSON.stringify(sceneFile, projectField, 2)) }
  );

  options.onProgress?.(86);
  const zipBytes = await wasmEngine.encodeMockupZip(entries);
  const blob = new Blob([preview, zipBytes.buffer as ArrayBuffer], { type: 'application/octet-stream' });
  options.onProgress?.(100);
  return { blob, filename: `${safeName}.mockup`, preview, thumbBlob };
}

/**
 * Fast (<1ms) detector checking whether ANY file (`.mckp`, `.mckp.png`, `.mockup`, or renamed `.png`)
 * contains an embedded Mockup Vision ZIP archive tail (`PK\x05\x06`).
 */
export async function isMockupArchiveFile(file: File): Promise<boolean> {
  if (MOCKUP_FILE_EXTENSION.test(file.name)) return true;
  if (file.size < 64) return false;
  // Quick scan of trailing 64KB for ZIP EOCD signature `50 4B 05 06`
  const tailSize = Math.min(file.size, 65557);
  const tailBuf = await file.slice(file.size - tailSize).arrayBuffer();
  const bytes = new Uint8Array(tailBuf);
  for (let i = bytes.length - 22; i >= 0; i--) {
    if (
      bytes[i] === 0x50 &&
      bytes[i + 1] === 0x4b &&
      bytes[i + 2] === 0x05 &&
      bytes[i + 3] === 0x06
    ) {
      try {
        const { thumbnailUrl } = await peekMockupArchive(file);
        URL.revokeObjectURL(thumbnailUrl);
        return true;
      } catch {
        return false;
      }
    }
  }
  return false;
}

export async function peekMockupArchive(
  file: Blob
): Promise<{
  name: string;
  thumbnailUrl: string;
  geometryMode: GeometryMode;
  masterSize: [number, number];
  imageCount: number;
}> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const files = await wasmEngine.parseMockupZip(bytes, ['manifest.json', 'thumbnail.webp', 'project.json', 'layers/master.bin']);
  const dec = new TextDecoder();

  const manifestBytes = files.get('manifest.json');
  if (!manifestBytes) {
    throw new Error('This project is missing its manifest.');
  }
  const manifest = readProjectJson(dec.decode(manifestBytes)) as MockupManifestV1;
  const thumbBytes = files.get('thumbnail.webp') || files.get('layers/master.bin');
  if (!thumbBytes) {
    throw new Error('This project is missing its preview.');
  }
  const thumbBlob = new Blob([thumbBytes.buffer as ArrayBuffer], { type: 'image/webp' });
  const meta = files.get('project.json');
  return {
    imageCount: meta ? readProjectIndex(meta).images.length : 1,
    name: manifest.name,
    thumbnailUrl: URL.createObjectURL(thumbBlob),
    geometryMode: manifest.geometryMode,
    masterSize: [manifest.masterWidth, manifest.masterHeight],
  };
}

export async function importMockupArchive(file: Blob): Promise<MockupScene> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  return readScene(await wasmEngine.parseMockupZip(bytes));
}

async function readScene(files: Map<string, Uint8Array>): Promise<MockupScene> {
  const dec = new TextDecoder();

  const manifestBytes = files.get('manifest.json');
  const sceneBytes = files.get('scene.json');
  const masterBytes = files.get('layers/master.bin');
  const whiteBytes = files.get('layers/white_plate.bin');
  const maskBytes = files.get('layers/mask.png');

  if (!manifestBytes || !sceneBytes || !masterBytes || !whiteBytes || !maskBytes) {
    throw new Error('This project is incomplete or damaged.');
  }

  const manifest = readProjectJson(dec.decode(manifestBytes)) as MockupManifestV1;
  const sceneFile = readProjectJson(dec.decode(sceneBytes)) as MockupSceneFileV1;

  const toBlob = (arr: Uint8Array, type: string) =>
    new Blob([arr.buffer as ArrayBuffer], { type });

  const masterBlob = toBlob(masterBytes, manifest.layersMime.master);
  const whitePlateBlob = toBlob(whiteBytes, manifest.layersMime.whitePlate);
  const maskBlob = toBlob(maskBytes, manifest.layersMime.mask);

  const reflBytes = files.get('layers/reflection.bin');
  const reflectionBlob = reflBytes
    ? toBlob(reflBytes, manifest.layersMime.reflection || 'image/webp')
    : undefined;

  const objMaskBytes = files.get('layers/object_mask.png');
  const objectMaskBlob = objMaskBytes
    ? toBlob(objMaskBytes, manifest.layersMime.objectMask || 'image/png')
    : undefined;

  const raw=sceneFile.perception;
  const occlusion=files.get('layers/occlusion.png');
  const perception:Perception|undefined=raw?.version===1?{
    version:1,maskSource:raw.maskSource==='mask'||raw.maskSource==='regions'?raw.maskSource:undefined,
    analysis:normalizeAnalysis(raw.analysis),maps:{},errors:{},
  }:undefined;
  if(perception) for(const k of MAP_KEYS){
    const bytes=files.get('perception/'+k+'.png');
    if(bytes) perception.maps[k]=toBlob(bytes,'image/png');
    if(typeof raw?.errors?.[k]==='string') perception.errors[k]=raw.errors[k]!.slice(0,160);
  }
  const normBytes = files.get('layers/normals.png') ?? (perception?.errors.normals?undefined:files.get('perception/normals.png'));
  const normalsBlob = normBytes
    ? toBlob(normBytes, manifest.layersMime.normals || 'image/png')
    : undefined;

  const depthBytes = files.get('layers/depth.png');
  const depthBlob = depthBytes
    ? toBlob(depthBytes, manifest.layersMime.depth || 'image/png')
    : undefined;

  const uvBytes = files.get('layers/uv_field.f32');
  const uvField =
    uvBytes && manifest.uvFieldMeta
      ? {
          width: manifest.uvFieldMeta.width,
          height: manifest.uvFieldMeta.height,
          data: new Float32Array(
            uvBytes.buffer.slice(uvBytes.byteOffset, uvBytes.byteOffset + uvBytes.byteLength)
          ),
        }
      : undefined;

  const decodeMedia = async (
    fileName: string,
    originalName: string,
    kind: 'image' | 'video',
    mimeType: string
  ): Promise<ArtworkMedia | null> => {
    const mediaBytes = files.get(fileName);
    if (!mediaBytes) return null;
    const blob = toBlob(mediaBytes, mimeType);
    const objectUrl = URL.createObjectURL(blob);
    if (kind === 'video') {
      const meta = await loadVideoMetadata(blob);
      return {
        kind: 'video',
        name: originalName,
        objectUrl,
        width: meta.width,
        height: meta.height,
        duration: meta.duration,
        mimeType,
        blob,
      };
    }
    const dims = await loadImageDimensions(blob);
    return {
      kind: 'image',
      name: originalName,
      objectUrl,
      width: dims.width,
      height: dims.height,
      mimeType,
      blob,
    };
  };

  const patches=sceneFile.surfaces.flatMap(s=>s.placements??[]);
  if(sceneFile.surfaces.length>MAX_PLACEMENTS || patches.length>MAX_PLACEMENTS ||
    (patches.length && sceneFile.surfaces.some(s=>!s.placements)) ||
    new Set(patches.filter(p=>p?.mesh).map(p=>p.mesh!.length)).size>1 ||
    (perception && (!perception.maps.regions || perception.analysis.surfaceCount!==patches.length)))
    throw new Error('Invalid surface map in project.');
  const surfaces: MockupSurface[] = await Promise.all(
    sceneFile.surfaces.map(async (s) => {
      const { mediaMeta, elementsMeta, ...rest } = s;
      if (rest.placements != null) validatePlacements(rest.placements);
      const elements: CanvasElement[] = [];

      if (elementsMeta?.length) {
        for (const em of elementsMeta) {
          const media = await decodeMedia(em.fileName, em.originalName, em.kind, em.mimeType);
          if (media) {
            elements.push({
              id: em.id || crypto.randomUUID(),
              x: em.x,
              y: em.y,
              width: em.width,
              height: em.height,
              rotation: em.rotation,
              opacity: em.opacity ?? 1,
              media,
            });
          }
        }
      } else if (mediaMeta) {
        const media = await decodeMedia(
          mediaMeta.fileName,
          mediaMeta.originalName,
          mediaMeta.kind,
          mediaMeta.mimeType
        );
        if (media) {
          elements.push(createFittedCanvasElement(media, rest.aspectRatio || 1));
        }
      }

      return {
        ...rest,
        elements,
        media: elements[elements.length - 1]?.media ?? null,
      };
    })
  );

  return {
    id: manifest.id || crypto.randomUUID(),
    name: manifest.name,
    createdAt: manifest.createdAt,
    geometryMode: manifest.geometryMode,
    material: manifest.material,
    masterWidth: manifest.masterWidth,
    masterHeight: manifest.masterHeight,
    palette: manifest.palette,
    surfaces,
    compositing: {
      ...sceneFile.compositing,
      maskOffset: maskOffsetPx(sceneFile.compositing.maskOffset),
      inkBleed: sceneFile.compositing.inkBleed ?? 0,
      dofStrength: sceneFile.compositing.dofStrength ?? 0,
      // Preserve the appearance of legacy projects; only newly processed scenes start with film.
      filmStrength: sceneFile.compositing.filmStrength ?? 0,
    },
    crop: sceneFile.crop,
    transparentBg: Boolean(sceneFile.transparentBg && objectMaskBlob),
    cylindricalMeta: manifest.cylindricalMeta,
    layers: {
      perception,occlusionBlob:occlusion?toBlob(occlusion,'image/png'):undefined,
      masterBlob,
      masterUrl: URL.createObjectURL(masterBlob),
      whitePlateBlob,
      whitePlateUrl: URL.createObjectURL(whitePlateBlob),
      reflectionBlob,
      reflectionUrl: reflectionBlob ? URL.createObjectURL(reflectionBlob) : undefined,
      maskBlob,
      maskUrl: URL.createObjectURL(maskBlob),
      objectMaskBlob,
      objectMaskUrl: objectMaskBlob ? URL.createObjectURL(objectMaskBlob) : undefined,
      objectBbox: manifest.objectBbox,
      normalsBlob,
      normalsUrl: normalsBlob ? URL.createObjectURL(normalsBlob) : undefined,
      depthBlob,
      depthUrl: depthBlob ? URL.createObjectURL(depthBlob) : undefined,
      depthSource: depthBlob ? 'nano_banana_3' : undefined,
      uvField,
    },
  };
}

/** Version 2 wraps independently editable photographs plus one shared artwork set. */
export async function exportMockupProject(project: import('../types/mockup').MockupProject, options: ArchiveOptions) {
  checkProjectSize(project.scenes.length);
  const active = project.scenes.find((s) => s.id === project.activeSceneId) ?? project.scenes[0];
  const entries: Array<{ name: string; data: Uint8Array }> = [];
  const enc = new TextEncoder();
  const records: Array<{ id: string; file: string }> = [];
  const artwork = new WeakMap<Blob, Blob>();
  let preview = options.previewPngBlob;
  let thumbnail: Blob | undefined;
  for (let i = 0; i < project.scenes.length; i++) {
    const scene = project.scenes[i];
    // Each image remains independently portable, including any faces visible only in that view.
    const result = await packScene(scene, {
      includeArtwork: options.includeArtwork,
      onProgress: p => options.onProgress?.(90 * (i + p / 100) / project.scenes.length),
    }, artwork);
    if (scene === active && !preview) {
      preview = result.preview;
      thumbnail = result.thumbBlob;
    }
    const file = `images/${i + 1}.mockup`;
    entries.push({ name: file, data: new Uint8Array(await result.blob.arrayBuffer()) });
    records.push({ id: scene.id, file });
  }
  if (!preview) throw new Error('Missing project preview.');
  const name = safeFileName(options.name || active.name || 'mockup');
  entries.push({ name: 'project.json', data: enc.encode(JSON.stringify({ version: 2, name, activeSceneId: active.id, layout: project.layout, images: records })) });
  // Keep a standard manifest/thumbnail for fast file picker previews and legacy detection.
  entries.push({ name: 'manifest.json', data: enc.encode(JSON.stringify({ version: 2, name, geometryMode: active.geometryMode, masterWidth: active.masterWidth, masterHeight: active.masterHeight })) });
  thumbnail ??= await createThumbnailBlob(preview, 512);
  entries.push({ name: 'thumbnail.webp', data: new Uint8Array(await thumbnail.arrayBuffer()) });
  options.onProgress?.(93);
  const zip = await wasmEngine.encodeMockupZip(entries);
  const blob = new Blob([preview, zip.buffer as ArrayBuffer], { type: 'application/octet-stream' });
  options.onProgress?.(100);
  return { blob, filename: `${name}.mckp` };
}

function readProjectIndex(bytes: Uint8Array) {
  const project = readProjectJson(new TextDecoder().decode(bytes));
  if (project?.version !== 2 || !Array.isArray(project.images) || !project.images.length ||
      project.images.length > 65532 || project.images.some((image: { file?: string }) => typeof image?.file !== 'string')) {
    throw new Error('Invalid mockup project.');
  }
  return project as { images: { file: string }[]; activeSceneId: string; layout: string };
}

export class ProjectRecoveryRequired extends Error {
  constructor() {
    super('Select a group of images to recover from this project.');
  }
}

export async function importMockupProject(file: Blob, partIndex?: number): Promise<import('../types/mockup').MockupProject> {
  const files = await wasmEngine.parseMockupZip(new Uint8Array(await file.arrayBuffer()));
  const meta = files.get('project.json');
  if (!meta) {
    const scene = await readScene(files);
    return { scenes: [scene], activeSceneId: scene.id, layout: 'carousel' };
  }
  const project = readProjectIndex(meta);
  const parts = recoveryParts(project.images.length);
  if (parts.length > 1 && partIndex === undefined) throw new ProjectRecoveryRequired();
  const part = parts[partIndex ?? 0];
  if (!part) throw new Error('This group of images is unavailable.');
  const scenes: MockupScene[] = [];
  try {
    for (const image of project.images.slice(part.start, part.end)) {
      const bytes = files.get(image.file);
      if (!bytes) throw new Error('An image is missing from this project.');
      const scene = await importMockupArchive(new Blob([bytes.buffer as ArrayBuffer]));
      if (parts.length > 1) scene.name = `${scene.name} (part ${partIndex! + 1})`;
      scenes.push(scene);
    }
  } catch (error) {
    for (const scene of scenes) releaseSceneUrls(scene, []);
    throw error;
  }
  const activeSceneId = scenes.find(s => s.id === project.activeSceneId)?.id ?? scenes[0].id;
  return { scenes, activeSceneId, layout: project.layout === 'masonry' ? 'masonry' : 'carousel' };
}

/** Rewrite only project metadata, including nested scenes. Keep the preview and raw layers intact. */
export async function scrubLegacyArchive(file: Blob, nested = false): Promise<Blob> {
  const files = await wasmEngine.parseMockupZip(new Uint8Array(await file.arrayBuffer()));
  if (!files.has('manifest.json')) throw new Error('Invalid cached project.');
  const entries = [];
  for (const [name, bytes] of files) {
    let data = bytes;
    if (name.endsWith('.json')) {
      data = new TextEncoder().encode(JSON.stringify(readProjectJson(new TextDecoder().decode(bytes))));
    } else if (!nested && name.endsWith('.mockup')) {
      const cleaned = await scrubLegacyArchive(new Blob([bytes as Uint8Array<ArrayBuffer>]), true);
      data = new Uint8Array(await cleaned.arrayBuffer());
    }
    entries.push({ name, data });
  }
  // Our store-only ZIPs have no archive comment. Locate the prefix from the end record.
  const end = new DataView(await file.slice(-22).arrayBuffer());
  const prefix = file.size - 22 - end.getUint32(12, true) - end.getUint32(16, true);
  if (end.getUint32(0, true) !== 0x06054b50 || prefix < 0 || entries.length !== end.getUint16(10, true)) {
    throw new Error('Incomplete cached project.');
  }
  const zip = await wasmEngine.encodeMockupZip(entries);
  return new Blob([file.slice(0, prefix), zip as Uint8Array<ArrayBuffer>], { type: file.type });
}
