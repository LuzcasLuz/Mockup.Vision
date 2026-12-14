import { refitArtwork } from './three/boxGeometry';
import type { ArtworkMedia, MockupProject, MockupScene } from '../types/mockup';

export function shareArtwork(target: MockupScene, source: MockupScene): MockupScene {
  return { ...target, surfaces: target.surfaces.map((surface, index) => {
    const shared = surface.artworkKey ? source.surfaces.find((s) => s.artworkKey === surface.artworkKey) ?? source.surfaces.find((s, i) => !s.artworkKey && i === index) : source.surfaces[index];
    if (!shared) return surface;
    if (surface.boxTurn !== undefined) {
      return { ...surface, elements: refitArtwork(shared, surface.aspectRatio), media: shared.media };
    }
    return { ...surface, elements: shared.elements, media: shared.media, aspectRatio: shared.aspectRatio };
  }) };
}

export function sceneUrls(scene: MockupScene): Set<string> {
  const urls = new Set<string>();
  for (const [key, value] of Object.entries(scene.layers)) if (key.endsWith('Url') && typeof value === 'string') urls.add(value);
  for (const surface of scene.surfaces) for (const element of surface.elements) {
    urls.add(element.media.objectUrl); if (element.media.previewUrl) urls.add(element.media.previewUrl);
  }
  return urls;
}
export function releaseSceneUrls(scene: MockupScene, keep: MockupScene[]) {
  const retained = new Set(keep.flatMap((s) => [...sceneUrls(s)]));
  for (const url of sceneUrls(scene)) if (!retained.has(url)) URL.revokeObjectURL(url);
}

/** Object URLs belong to the old page. Rebuild them on the private IndexedDB clone,
 * preserving shared artwork and layer references across the board. */
export function restoreProjectUrls(project: MockupProject): MockupProject {
  const restored = new Set<ArtworkMedia>();
  const urls = new Map<Blob, string>();
  const urlFor = (blob: Blob) => {
    const url = urls.get(blob) ?? URL.createObjectURL(blob);
    urls.set(blob, url);
    return url;
  };
  for (const scene of project.scenes) {
    const layers = scene.layers;
    for (const key of ['master', 'whitePlate', 'mask', 'objectMask', 'reflection', 'depth', 'normals'] as const) {
      const blob = layers[`${key}Blob`];
      if (blob) layers[`${key}Url`] = urlFor(blob);
    }
    for (const surface of scene.surfaces) {
      for (const element of surface.elements) {
        const media = element.media;
        if (restored.has(media)) continue;
        media.objectUrl = urlFor(media.blob);
        delete media.previewUrl;
        restored.add(media);
      }
      surface.media = surface.elements.at(-1)?.media ?? null;
    }
  }
  return project;
}
