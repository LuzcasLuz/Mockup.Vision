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
  key?: MapKey;
  /** Source to regenerate for a processed view. */
  source?: MapKey;
  error?: string;
}
export function inspectionLayers({ layers: l, compositing }: MockupScene): InspectLayer[] {
  const derived = 'Processed locally';
  const offset = compositing.maskOffset ?? 0;
  const maskOrigin = l.perception?.maskSource === 'mask' ? 'Nano Banana 3 · Alpha'
    : l.perception?.maskSource === 'regions' ? 'Nano Banana 3 · Surface IDs' : 'Saved mask';
  return [
    { title: 'Final', origin: 'Canvas' },
    { title: 'Mask', source: 'mask', origin: offset ? maskOrigin + ' · ' + (offset > 0 ? '+' : '') + offset + 'px' : maskOrigin, blob: l.maskBlob },
    { title: 'Shadows', source: 'white', origin: derived, blob: l.whitePlateBlob },
    { title: 'Glare', source: 'black', origin: derived, blob: l.reflectionBlob },
    { title: 'UV', origin: 'Projection grid' },
    { title: 'Photo', origin: 'Master image', blob: l.masterBlob },
    { title: 'Object', source: 'cutout', origin: l.perception?.maskSource && l.perception.maps.cutout ? 'Nano Banana 3 · Cutout' : 'Saved cutout', blob: l.objectMaskBlob },
    { title: 'Occlusions', source: 'regions', origin: 'From surface IDs', blob: l.occlusionBlob },
    { title: 'Depth', source: 'depth', origin: l.perception ? derived : 'Project depth', blob: l.depthBlob },
    ...MAP_KEYS.map((key) => ({
      key,
      title: mapNames[key],
      origin: l.perception ? 'Nano Banana 3' : 'Legacy project',
      blob: l.perception?.maps[key] ?? (key === 'normals' ? l.normalsBlob : undefined),
      error: l.perception?.errors[key],
    })),
  ];
}
