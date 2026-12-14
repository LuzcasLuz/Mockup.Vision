export type AppStage =
  | 'initial_load'
  | 'home'
  | 'create'
  | 'load'
  | 'generating_previews'
  | 'select_variation'
  | 'processing_final'
  | 'studio';

export type AspectRatioOption = '4:3' | '3:4' | '1:1' | '4:5' | '16:9' | '9:16';

export const RESOLUTION_PIXELS = { '1K': 1024, '2K': 2048, '4K': 4096, '8K': 8192 } as const;
export type TargetResolution = keyof typeof RESOLUTION_PIXELS;
export const TARGET_RESOLUTIONS = Object.keys(RESOLUTION_PIXELS) as TargetResolution[];
export type MapResolution = Exclude<TargetResolution, '8K'>;

export type GeometryMode = 'planar_single' | 'multi_face_3d' | 'cylindrical' | 'irregular';

export type SurfaceMaterial =
  | 'glass_screen'
  | 'matte_paper'
  | 'kraft_cardboard'
  | 'ceramic'
  | 'fabric'
  | 'metallic';

export interface AmbientPalette {
  leftBg: string;
  rightBg: string;
  wordmarkTint: string;
  controlBg: string;
}

export interface Point2D {
  x: number; // normalized 0..1
  y: number; // normalized 0..1
}

export interface SurfaceTransform {
  offsetX: number; // -1..1
  offsetY: number; // -1..1
  scale: number; // 0.1..5
  rotation: number; // degrees
  fitMode: 'cover' | 'contain' | 'stretch';
  bgColor: string;
}

export interface ArtworkMedia {
  kind: 'image' | 'video';
  name: string;
  objectUrl: string;
  /** Lightweight <=1024px proxy URL for ultra-fast 120fps Left Canvas DOM preview of huge photos */
  previewUrl?: string;
  width: number;
  height: number;
  duration?: number; // seconds, if video
  mimeType: string;
  blob: Blob;
}

/**
 * Interactive object placed on a surface artboard.
 * Coordinates are normalized relative to the artboard (0..1).
 */
export interface CanvasElement {
  id: string;
  /** Center X in normalized artboard space (0.5 = centered) */
  x: number;
  /** Center Y in normalized artboard space (0.5 = centered) */
  y: number;
  /** Width in normalized artboard width (1.0 = full artboard width) */
  width: number;
  /** Height in normalized artboard height (1.0 = full artboard height) */
  height: number;
  /** Clockwise rotation in degrees */
  rotation: number;
  opacity: number;
  media: ArtworkMedia;
}

/** A visible application of a shared artboard. Geometry belongs to the photo. */
export interface ArtworkPlacement {
  object: number;
  shape: 'plane' | 'fold' | 'cylinder';
  /** Source region in the ordered perception response, independent of the artboard. */
  region?: number;
  /** Horizontal interval in the continuous artwork for a facing-page spread. */
  strength?: number;
  interval?: [number, number];
  corners: [Point2D, Point2D, Point2D, Point2D];
  originalCorners: [Point2D, Point2D, Point2D, Point2D];
  bbox: [number, number, number, number];
  invHomography: number[];
  /** Residual UV displacement on a uniform grid in rectified space. */
  mesh?: number[];
}

export interface MockupSurface {
  finish?: Partial<Pick<CompositingSettings, 'shadowStrength' | 'reflectionStrength' | 'inkBleed'>>;
  role?: string;
  material?: SurfaceMaterial;
  id: number; // 1..32 (displayed as "01", "02", "03")
  label: string;
  artworkKey?: string;
  placements?: ArtworkPlacement[];
  areaRatio: number;
  bbox: [number, number, number, number]; // minX, minY, maxX, maxY
  /** Ordered TL, TR, BR, BL in normalized [0..1] image coordinates */
  corners: [Point2D, Point2D, Point2D, Point2D];
  originalCorners?: [Point2D, Point2D, Point2D, Point2D];
  /** Physical estimated aspect ratio (width / height) for the Left flat editor */
  aspectRatio: number;
  /** Clockwise quarter turns from box UV to artwork UV. */
  boxTurn?: number;
  /** Optional 3D camera-space average normal for multi-face 3D proxy mesh */
  normal3D?: [number, number, number];
  planarity?: number;
  /** Row-major 3x3 inverse homography (screen UV -> artwork UV) */
  invHomography: number[];
  /** Surface transform in the version 1 scene manifest. */
  transform: SurfaceTransform;
  /** Ordered elements on this surface (bottom -> top) */
  elements: CanvasElement[];
  /** Optional primary media shortcut (mirrors top element if present) */
  media: ArtworkMedia | null;
}

export interface CompositingSettings {
  /** Signed offset of the print mask, in uncropped photo pixels. Zero uses the source alpha. */
  maskOffset?: number;
  shadowStrength: number; // 0..1.6 (Multiply diffuse shading + texture)
  reflectionStrength: number; // 0..2.0 (Screen/Add specular glare / glaze / metallic sheen)
  displacementStrength: number; // 0..2.0 (for irregular / cylindrical UV warp)
  emissiveBoost: number; // 0..1.0 (for illuminated phone/laptop screens)
  inkBleed: number; // 0..1.0 (capillary ink absorption & fiber bleed on paper/kraft/fabric/ceramic/foil)
  dofStrength: number; // 0..1.0 (GPU thin-lens optical Depth of Field driven by RGB depth map, default 0)
  filmStrength: number; // 0..3, negative-film optics and exposure-dependent grain; new scenes start at 0.16
  artworkContrast: number; // 0.6..1.5
  artworkSaturation: number; // 0..1.6
  wrapOffsetU: number; // -0.5..0.5 (horizontal spin on cylindrical labels)
  wrapSpan: number; // 0.3..1.5 (visible label width on cylinder)
}

export interface CropState {
  active: boolean;
  /** Normalized crop box within the master image [0..1] */
  x: number;
  y: number;
  w: number;
  h: number;
  aspectLock: 'original' | 'free' | '1:1' | '4:5' | '4:3' | '3:4' | '16:9' | '9:16';
}

export const MAP_KEYS = ['regions', 'cutout', 'normals', 'depth', 'white', 'black', 'mask'] as const;
export type MapKey = typeof MAP_KEYS[number];
export interface Perception {
  resolution?: TargetResolution;
  /** The stored master already has a clean substrate under the artwork. */
  template?: 'white' | 'neutral';
  /** Coverage derived locally from Surface IDs or from a dedicated AI mask. */
  maskSource?: 'regions' | 'mask';
  version: 1;
  analysis: import('../engine/gemini/prompts').StructuralAnalysis;
  maps: Partial<Record<MapKey, Blob>>;
  errors: Partial<Record<MapKey, string>>;
}

export interface MockupScene {
  id: string;
  name: string;
  createdAt: string;
  geometryMode: GeometryMode;
  material: SurfaceMaterial;
  masterWidth: number;
  masterHeight: number;
  palette: AmbientPalette;
  surfaces: MockupSurface[];
  compositing: CompositingSettings;
  crop: CropState;
  /** When true, strips the background using Gemini's isolated object cutout, scales/centers the hero object, and exports tightly-trimmed transparent PNGs */
  transparentBg?: boolean;
  /** Binary / image layer blobs for WebGPU/WebGL2 + .mckp export */
  layers: {
    perception?: Perception;
    occlusionBlob?: Blob;
    masterBlob: Blob;
    masterUrl: string;
    whitePlateBlob: Blob;
    whitePlateUrl: string;
    reflectionBlob?: Blob;
    reflectionUrl?: string;
    /** RGBA mask where R=surface_id*40 (or 255), A=guided anti-aliased alpha */
    maskBlob: Blob;
    maskUrl: string;
    /** Isolated full hero object cutout mask (A = guided anti-aliased foreground alpha) */
    objectMaskBlob?: Blob;
    objectMaskUrl?: string;
    /** Tight normalized [minX, minY, maxX, maxY] bounding box of the isolated hero object */
    objectBbox?: [number, number, number, number];
    /** Raw per-pixel surface label map (1..6) for multi-face separation */
    labelMapBlob?: Blob;
    normalsBlob?: Blob;
    normalsUrl?: string;
    depthBlob?: Blob;
    depthUrl?: string;
    depthSource?: 'nano_banana_3' | 'estimated';
    /** Optional dense RG32F UV field for cylindrical or irregular surfaces */
    uvField?: {
      width: number;
      height: number;
      data: Float32Array;
    };
  };
  cylindricalMeta?: {
    wrapAspect: number;
    cameraPitchRad: number;
    axisAngleRad: number;
  };
}

export interface VariationTile {
  subject?: import('../engine/progressSubject').ProgressSubject;
  id: number;
  blob: Blob;
  url: string;
  width: number;
  height: number;
}

export interface MockupProject {
  scenes: MockupScene[];
  activeSceneId: string;
  layout: 'carousel' | 'masonry';
}

export interface ReferenceImage {
  id: string;
  blob: Blob;
  url: string;
  name: string;
}

export interface ProgressInfo {
  subject?: import('../engine/progressSubject').ProgressSubject;
  percent: number;
  label: string;
  detail?: string;
}

export interface ProgressFrame {
  blob: Blob;
  kind: 'photo' | 'preview' | MapKey;
}
