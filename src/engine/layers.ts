import { MAP_KEYS, type MapKey, type MockupScene } from '../types/mockup';

export const mapNames: Record<MapKey, string> = {
  mask: 'AI mask',
  regions: 'Surface IDs',
  cutout: 'Cutout RGBA',
  normals: 'Normals',
  depth: 'RGB depth',
  white: 'White plate',
  black: 'Black plate',
};
export interface InspectLayer {
  title: string;
  origin: string;
  blob?: Blob;
  /** A neutral pass contributes nothing, even when saved as an opaque PNG. */
  neutral?: 'white' | 'black';
  key?: MapKey;
  /** Source to regenerate for a processed view. */
  source?: MapKey;
  error?: string;
}

// Uniform IDs and front-facing normals can be meaningful. A highlight as
// small as one pixel is also enough to keep an otherwise dark map.
export function layerPixels(rgba: Uint8Array | Uint8ClampedArray) {
  let black = true, white = true, visible = false;
  for (let i = 0; i < rgba.length; i += 4) {
    if (!rgba[i + 3]) continue;
    visible = true;
    if (rgba[i] || rgba[i + 1] || rgba[i + 2]) black = false;
    if (rgba[i] !== 255 || rgba[i + 1] !== 255 || rgba[i + 2] !== 255) white = false;
    if (!black && !white) return 'content';
  }
  return !visible ? 'transparent' : black ? 'black' : 'white';
}

export function inspectionLayers({ layers: l, compositing }: MockupScene): InspectLayer[] {
  const derived = 'Processed locally';
  const offset = compositing.maskOffset ?? 0;
  const maskOrigin = l.perception?.maskSource === 'mask' ? 'Nano Banana 3 · Alpha'
    : l.perception?.maskSource === 'regions' ? 'Local mask from Surface IDs' : 'Saved mask';
  return [
    { title: 'Final', origin: 'Canvas' },
    { title: 'Mask', source: 'mask', origin: offset ? maskOrigin + ' · ' + (offset > 0 ? '+' : '') + offset + 'px' : maskOrigin,
      blob: l.maskBlob, error: l.perception?.maskSource === 'regions' ? l.perception.errors.mask : undefined },
    { title: 'Shadows', source: 'white', origin: derived, blob: l.whitePlateBlob, neutral: 'white' },
    { title: 'Glare', source: 'black', origin: derived, blob: l.reflectionBlob, neutral: 'black' },
    { title: 'UV', origin: 'Projection grid' },
    l.perception?.template
      ? { title: 'Blank template', source: 'white', origin: l.perception.template === 'white' ? 'White plate' : 'Neutral fill', blob: l.masterBlob }
      : { title: 'Photo', origin: 'Master image', blob: l.masterBlob },
    { title: 'Object', source: 'cutout', origin: l.perception?.maskSource && l.perception.maps.cutout ? 'Nano Banana 3 · Cutout' : 'Saved cutout', blob: l.objectMaskBlob },
    { title: 'Occlusions', source: 'regions', origin: 'From surface IDs', blob: l.occlusionBlob, neutral: 'black' },
    { title: 'Depth', source: 'depth', origin: l.perception ? derived : 'Project depth', blob: l.depthBlob },
    ...MAP_KEYS.filter(key => key !== 'mask' || l.perception?.maskSource !== 'regions').map((key) => ({
      key,
      neutral: key === 'black' || key === 'white' ? key : undefined,
      title: mapNames[key],
      origin: l.perception ? 'Nano Banana 3' : 'Legacy project',
      blob: l.perception?.maps[key] ?? (key === 'normals' ? l.normalsBlob : undefined),
      error: l.perception?.errors[key],
    })),
  ];
}
