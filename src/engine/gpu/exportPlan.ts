import { getActiveSceneViewRect } from '../cutoutUtils';
import { RESOLUTION_PIXELS, type MockupScene, type MockupSurface } from '../../types/mockup';

export type Dimensions = { width: number; height: number };
export type VideoExportFormat = 'mp4' | 'webm';

export function longestSide(size: Dimensions) {
  return Math.max(size.width, size.height);
}

function evenSize(value: number) {
  return Math.max(2, Math.round(value) & ~1);
}

export function getNativeExportDimensions(scene: MockupScene, scaleMultiplier = 1): Dimensions {
  const vr = getActiveSceneViewRect(scene, { forExport: true });
  // Preserve odd pixel counts in stills. Only the video encoder needs even dimensions.
  return {
    width: Math.max(1, Math.round(scene.masterWidth * vr[2] * scaleMultiplier)),
    height: Math.max(1, Math.round(scene.masterHeight * vr[3] * scaleMultiplier)),
  };
}

export function hasCutout(scene: MockupScene) {
  return Boolean(scene.transparentBg && scene.layers.objectMaskBlob && scene.layers.objectBbox);
}

export function hasVideo(scene: MockupScene) {
  return scene.surfaces.some(surface => surface.elements.some(element => element.media.kind === 'video'));
}

/** Use the same crop, rounding and maximum side in the panel, renderer and PSD. */
export function imageExportSize(scene: MockupScene, limit: number) {
  const scale = Math.min(1, limit / longestSide(getNativeExportDimensions(scene)));
  return { ...getNativeExportDimensions(scene, scale), scale };
}

/** A maximum above the native size must never imply an upscale. */
export function resolutionOptions(nativeSide: number, caps: number[] = Object.values(RESOLUTION_PIXELS)) {
  const options = [];
  for (const value of caps) {
    if (value > nativeSide) {
      options.push({ value: nativeSide, label: 'Original' });
      break;
    }
    const label = value % 1024 === 0 && value >= 1024 ? `${value / 1024}K` : `${value} px`;
    options.push({ value, label });
    if (value === nativeSide) break;
  }
  return options;
}

export function documentSize(images: Dimensions[]): Dimensions {
  return {
    width: Math.max(...images.map(image => image.width)),
    height: Math.max(...images.map(image => image.height)),
  };
}

export type VideoExportPlan = Dimensions & {
  format: VideoExportFormat;
  fps: number;
} & ({ config: VideoEncoderConfig; mime?: never } | { mime: string; config?: never });

/** Check support before download. A plan is reused unchanged by the encoder. */
export async function videoExportPlans(
  native: Dimensions, fps: number, format: VideoExportFormat = 'mp4', maxDimension = 3840,
): Promise<VideoExportPlan[]> {
  if (Math.min(native.width, native.height, maxDimension) < 2) return [];
  const largest = evenSize(Math.min(maxDimension, longestSide(native), format === 'mp4' ? 3840 : Infinity));
  const limits = [...[1024, 1920, 2048].filter(limit => limit < largest), largest];
  const sizes = limits.map(limit => {
    const scale = limit / longestSide(native);
    return { width: evenSize(native.width * scale), height: evenSize(native.height * scale) };
  });
  if (typeof VideoEncoder !== 'undefined' && typeof VideoFrame !== 'undefined') {
    const codecs = format === 'mp4'
      ? ['avc1.640034', 'avc1.4D0034', 'avc1.420034', 'avc1.42002a']
      : ['vp09.00.41.08', 'vp8'];
    const plans: VideoExportPlan[] = [];
    for (const { width, height } of sizes) {
      for (const codec of codecs) {
        const candidate: VideoEncoderConfig = {
          codec, width, height, framerate: fps,
          bitrate: Math.min(30_000_000, Math.max(2_000_000, Math.round(width * height * fps * 0.16))),
          hardwareAcceleration: 'no-preference', latencyMode: 'quality',
          ...(format === 'mp4' ? { avc: { format: 'avc' as const } } : {}),
        };
        try {
          const support = await VideoEncoder.isConfigSupported(candidate);
          if (!support.supported) continue;
          const config = support.config ?? candidate;
          if (!plans.some(p => p.width === config.width && p.height === config.height)) {
            plans.push({ format, fps, width: config.width, height: config.height, config });
          }
          break;
        } catch { /* Unsupported profile. Try another one at this exact size. */ }
      }
    }
    if (plans.length) return plans;
  }
  if (typeof MediaRecorder !== 'undefined' && typeof HTMLCanvasElement !== 'undefined' &&
      typeof HTMLCanvasElement.prototype.captureStream === 'function') {
    const types = format === 'mp4'
      ? ['video/mp4;codecs=avc1.42E01E', 'video/mp4']
      : ['video/webm;codecs=vp9', 'video/webm'];
    const mime = types.find(type => MediaRecorder.isTypeSupported(type));
    // MediaRecorder exposes MIME support only, so report its canvas size.
    if (mime) return sizes.map(size => ({ ...size, format, fps, mime }));
  }
  return [];
}

/** Resolve printable detail from the projected area, including a crop zoom. */
export function boardResolution(surface:MockupSurface, width:number, height:number, rect:number[]) {
  const [x,y,r,b]=surface.bbox;
  const projected=Math.max((r-x)*width/rect[2],(b-y)*height/rect[3]);
  return Math.min(8192,Math.max(1024,Math.ceil(projected*1.2/2)*2));
}
