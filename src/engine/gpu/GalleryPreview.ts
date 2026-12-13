import { getActiveSceneViewRect } from '../cutoutUtils';
import type { MockupScene, MockupSurface } from '../../types/mockup';
import { MockupGpuRenderer } from './MockupRenderer';
import { renderSurfaceElementsToCanvas } from './SurfaceCompositor';

export function previewAspect(image: MockupScene) {
  const rect = getActiveSceneViewRect(image);
  return (image.masterWidth * rect[2]) / Math.max(1, image.masterHeight * rect[3]);
}

type Tile = { image: MockupScene; dest: HTMLCanvasElement; version: number; video: boolean };
type Uploaded = { elements: MockupSurface['elements']; aspect: number; version: number };

function unchanged(prev: Tile | undefined, tile: Tile) {
  if (!prev || prev.dest !== tile.dest || prev.version !== tile.version) return false;
  const a = prev.image, b = tile.image;
  return a.layers === b.layers && a.surfaces === b.surfaces && a.compositing === b.compositing
    && a.crop === b.crop && a.transparentBg === b.transparentBg;
}

/** One GPU context for the whole board. Pending edits replace older edits in place
 * so the last tile gets a turn even during a continuous drag. */
export class GalleryPreview {
  private canvas = new OffscreenCanvas(1, 1);
  private renderer = new MockupGpuRenderer(this.canvas, { gallery: true });
  private flats: OffscreenCanvas[] = [];
  private uploaded: Array<Uploaded | undefined> = [];
  private tiles = new Map<string, Tile>();
  private pending = new Set<string>();
  private media = new Map<string, TexImageSource>();
  private frame = 0;
  private playing = 0;
  private loading = false;
  private disposed = false;
  private size = 640;

  update(scenes: MockupScene[], canvases: Map<string, HTMLCanvasElement>, media: Map<string, TexImageSource>, version: number) {
    this.media = media;
    const size = this.renderer.prepareGallery(scenes);
    const resize = this.size !== size;
    this.size = size;
    if (resize) this.uploaded = [];
    for (const id of this.tiles.keys()) {
      if (canvases.has(id)) continue;
      this.tiles.delete(id);
      this.pending.delete(id);
    }
    let hasVideo = false;
    for (const image of scenes) {
      const dest = canvases.get(image.id);
      if (!dest) continue;
      const video = image.surfaces.some(s => s.elements.some(e => e.media.kind === 'video'));
      hasVideo ||= video;
      const tile = { image, dest, version, video };
      if (resize || !unchanged(this.tiles.get(image.id), tile)) this.pending.add(image.id);
      this.tiles.set(image.id, tile);
    }
    if (hasVideo && !this.playing) {
      this.playing = window.setInterval(() => {
        for (const [id, tile] of this.tiles) if (tile.video) this.pending.add(id);
        this.schedule();
      }, 160);
    } else if (!hasVideo && this.playing) {
      window.clearInterval(this.playing);
      this.playing = 0;
    }
    this.schedule();
  }

  private schedule() {
    if (this.disposed || this.loading || this.frame || !this.pending.size) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      const id = this.pending.values().next().value;
      if (id === undefined) return;
      this.pending.delete(id);
      this.loading = true;
      void this.paint(id).catch(error => console.error('[Gallery]', error)).finally(() => {
        this.loading = false;
        this.schedule();
      });
    });
  }

  private async paint(id: string) {
    const requested = this.tiles.get(id);
    if (!requested) return;
    const size = this.size;
    await this.renderer.loadScene(requested.image, { maxMasterDim: size });
    const tile = this.tiles.get(id);
    if (!tile || this.disposed || size !== this.size || tile.image.layers !== requested.image.layers) return;
    // Use the latest transform even if it changed while decoding the photograph.
    this.pending.delete(id);
    const { image, dest, version } = tile;
    image.surfaces.forEach((surface, i) => {
      const { elements, aspectRatio: aspect } = surface;
      const prev = this.uploaded[i];
      if (prev?.elements === elements && prev.aspect === aspect && prev.version === version
        && !elements.some(e => e.media.kind === 'video')) return;
      const flat = this.flats[i] ??= new OffscreenCanvas(1, 1);
      if (elements.length && renderSurfaceElementsToCanvas(flat, surface, this.media, size, 'fast')) {
        this.renderer.uploadSurfaceMedia(i, flat, true);
      } else this.renderer.clearSurfaceMedia(i);
      this.uploaded[i] = { elements, aspect, version };
    });
    const ratio = previewAspect(image);
    const width = Math.max(1, Math.round(size * Math.min(1, ratio)));
    const height = Math.max(1, Math.round(size * Math.min(1, 1 / ratio)));
    if (this.canvas.width !== width) this.canvas.width = width;
    if (this.canvas.height !== height) this.canvas.height = height;
    this.renderer.render(image, { viewRect: getActiveSceneViewRect(image), transparentBg: image.transparentBg, supersample: false, previewBlank: true });
    if (dest.width !== width) dest.width = width;
    if (dest.height !== height) dest.height = height;
    const context = dest.getContext('2d');
    if (context) {
      context.globalCompositeOperation = 'copy';
      context.drawImage(this.canvas, 0, 0);
    }
  }

  dispose() {
    this.disposed = true;
    window.clearInterval(this.playing);
    cancelAnimationFrame(this.frame);
    this.tiles.clear();
    this.pending.clear();
    this.renderer.dispose();
  }
}
