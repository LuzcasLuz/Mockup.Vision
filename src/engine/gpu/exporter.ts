import { MockupGpuRenderer } from './MockupRenderer';
import type { PsdExportOptions } from './psdExporter';
import { renderFilmCanvas } from './FilmSimulation';
import { renderSurfaceElementsToCanvas } from './SurfaceCompositor';
import { getActiveSceneViewRect, trimTransparentCanvas } from '../cutoutUtils';
import type { MockupScene } from '../../types/mockup';
import { boardResolution, getNativeExportDimensions, hasCutout, videoExportPlans, type VideoExportFormat, type VideoExportPlan } from './exportPlan';

export type ImageExportFormat = 'image/png' | 'image/webp' | 'image/jpeg';
export { getNativeExportDimensions, type VideoExportFormat };

/** Give input and progress updates a turn between expensive tiles, including in background tabs. */
export function yieldExport() {
  return new Promise<void>(resolve => setTimeout(resolve, 0));
}

/**
 * TILED 4K / 8K GPU HIGH-RES IMAGE EXPORTER
 * Composites every surface's layered CanvasElements at projected resolution, uploads to WebGL2,
 * and renders the exact cropped region in 2048x2048 tiles with 4x RGSS supersampling.
 */
interface StillOptions {
  scene: MockupScene;
  mediaByElementId: Map<string, TexImageSource>;
  staticBitmapsByElementId?: Map<string, ImageBitmap>;
  scaleMultiplier?: number;
  onProgress?: (pct: number) => void;
}

export async function renderMockupCanvas(opts: StillOptions) {
  const { width, height } = getNativeExportDimensions(opts.scene, opts.scaleMultiplier ?? 1);
  const TILE_SIZE = 2048;

  const isTransparent = hasCutout(opts.scene);
  const viewRect = getActiveSceneViewRect(opts.scene, { forExport: true });

  const tileCanvas = new OffscreenCanvas(
    Math.min(width, TILE_SIZE),
    Math.min(height, TILE_SIZE)
  );
  const outCanvas = new OffscreenCanvas(width, height);
  const outCtx = outCanvas.getContext('2d');
  if (!outCtx) throw new Error('Could not allocate export canvas.');

  const renderer = new MockupGpuRenderer(tileCanvas, { alpha: true });
  try {
    await renderer.loadScene(opts.scene);
    opts.onProgress?.(15);

    // Use full-res 4K static ImageBitmaps for image layers, falling back to live video frames
    const fullResMedia = new Map<string, TexImageSource>(opts.mediaByElementId);
    if (opts.staticBitmapsByElementId) {
      opts.staticBitmapsByElementId.forEach((bmp, id) => fullResMedia.set(id, bmp));
    }

    // Composite each surface's elements at projected resolution
    for (let i = 0; i < opts.scene.surfaces.length; i++) {
      const surf = opts.scene.surfaces[i];
      if (surf.elements.length > 0) {
        const comp = new OffscreenCanvas(1, 1);
        const drew = renderSurfaceElementsToCanvas(comp, surf, fullResMedia, boardResolution(surf,width,height,viewRect), 'high');
        if (drew) {
          renderer.uploadSurfaceMedia(i, comp, false);
        }
      }
    }

    const cols = Math.ceil(width / TILE_SIZE);
    const rows = Math.ceil(height / TILE_SIZE);
    const totalTiles = cols * rows;
    let done = 0;

    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const tx = c * TILE_SIZE;
        const ty = r * TILE_SIZE;
        const tw = Math.min(TILE_SIZE, width - tx);
        const th = Math.min(TILE_SIZE, height - ty);

        const bleed = opts.scene.compositing.dofStrength > 0.001 ? Math.ceil(Math.min(width, height) * 0.025) + 4 : 0;
        const padL = Math.min(bleed, tx), padT = Math.min(bleed, ty);
        const padR = Math.min(bleed, width - tx - tw), padB = Math.min(bleed, height - ty - th);
        const renderW = tw + padL + padR, renderH = th + padT + padB;
        if (tileCanvas.width !== renderW) tileCanvas.width = renderW;
        if (tileCanvas.height !== renderH) tileCanvas.height = renderH;
        const subX = viewRect[0] + ((tx - padL) / width) * viewRect[2];
        const subY = viewRect[1] + ((ty - padT) / height) * viewRect[3];
        renderer.render(opts.scene, {
          viewRect: [subX, subY, renderW / width * viewRect[2], renderH / height * viewRect[3]],
          supersample: true, transparentBg: isTransparent,
          dofReferenceSize: Math.min(width, height),
          film: false,
        });
        outCtx.drawImage(tileCanvas, padL, padT, tw, th, tx, ty, tw, th);
        done++;
        opts.onProgress?.(Math.round(15 + (done / totalTiles) * 75));
        if (done < totalTiles) await yieldExport();
      }
    }
  } finally {
    renderer.dispose();
    // A temporary export context should never evict the live editor during a batch.
    tileCanvas.getContext('webgl2')?.getExtension('WEBGL_lose_context')?.loseContext();
  }
  opts.onProgress?.(93);

  // Retain the exact view rect here so animation and depth stay registered before any still-only trim.
  const filmCanvas = opts.scene.compositing.filmStrength > 0 ? renderFilmCanvas(outCanvas, opts.scene.compositing.filmStrength, opts.scene.id) : outCanvas;
  return { canvas: filmCanvas, isTransparent };
}

export async function exportHighResImage(opts: StillOptions & { format: ImageExportFormat; quality?: number }) {
  const { canvas, isTransparent } = await renderMockupCanvas(opts);
  const exportFormat = isTransparent ? 'image/png' : opts.format;
  const finalCanvas = isTransparent ? trimTransparentCanvas(canvas, 0.01) : canvas;
  opts.onProgress?.(96);

  const blob = await finalCanvas.convertToBlob({
    type: exportFormat,
    quality: opts.quality ?? 0.96,
  });
  opts.onProgress?.(100);

  const ext = blob.type === 'image/png' ? 'png' : blob.type === 'image/webp' ? 'webp' : 'jpg';
  return { blob, width: finalCanvas.width, height: finalCanvas.height, ext };
}

export type DocumentRender = PsdExportOptions & {
  kind: 'preview' | 'psd';
  scenes?: MockupScene[];
  maxDimension: number;
};

/** Shared renderer for the export worker and browsers without worker WebGL. */
export async function renderDocument(options: DocumentRender): Promise<Blob> {
  if (options.kind === 'psd') {
    const { exportLayeredMockupPsd } = await import('./psdExporter');
    return (await exportLayeredMockupPsd(options)).blob;
  }
  const { width, height } = getNativeExportDimensions(options.scene);
  return (await exportHighResImage({
    ...options, format: 'image/png', scaleMultiplier: Math.min(1, options.maxDimension / Math.max(width, height)),
  })).blob;
}

/**
 * 100% CLIENT-SIDE DETERMINISTIC VIDEO EXPORTER (WebCodecs H.264 MP4 / VP9 WebM)
 * Steps all video elements across all surfaces deterministically frame-by-frame!
 */
export async function exportMockupVideo(opts: {
  scene: MockupScene; staticBitmapsByElementId: Map<string, ImageBitmap>; format: VideoExportFormat;
  plan?: VideoExportPlan; fps?: number; maxDimension?: number; durationSec?: number; onProgress?: (pct: number) => void;
}): Promise<{ blob: Blob; width: number; height: number; ext: string }> {
  const plan = opts.plan ?? (await videoExportPlans(
    getNativeExportDimensions(opts.scene), opts.fps ?? 30, opts.format, opts.maxDimension,
  )).at(-1);
  if (!plan || plan.format !== opts.format) throw new Error('This browser cannot encode the selected video format.');
  const { width, height, config, fps, mime } = plan;
  const sources = new Map<string, TexImageSource>(opts.staticBitmapsByElementId);
  const videos: HTMLVideoElement[] = [];
  let duration = opts.durationSec ?? 0;
  let renderer: MockupGpuRenderer | null = null;
  let encoder: VideoEncoder | null = null;
  let stream: MediaStream | null = null;
  try {
    for (const surface of opts.scene.surfaces) for (const element of surface.elements) {
      if (element.media.kind !== 'video') continue;
      const video = document.createElement('video');
      video.muted = true; video.playsInline = true; video.preload = 'auto';
      video.style.cssText = 'position:fixed;bottom:0;right:0;width:2px;height:2px;opacity:.01;pointer-events:none';
      document.body.appendChild(video); videos.push(video);
      await new Promise<void>((resolve, reject) => {
        const timeout = window.setTimeout(() => finish(new Error(`Video could not load: ${element.media.name}`)), 12000);
        const ready = () => finish();
        const fail = () => finish(new Error(`Video format is not supported: ${element.media.name}`));
        function finish(error?: Error) { window.clearTimeout(timeout); video.removeEventListener('loadeddata', ready); video.removeEventListener('error', fail); error ? reject(error) : resolve(); }
        video.addEventListener('loadeddata', ready, { once: true }); video.addEventListener('error', fail, { once: true });
        video.src = element.media.objectUrl; video.load(); if (video.readyState >= 2) ready();
      });
      sources.set(element.id, video);
      if (!opts.durationSec && Number.isFinite(video.duration)) duration = Math.max(duration, video.duration);
    }
    duration = Math.max(0.1, duration || 4);
    const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height;
    renderer = new MockupGpuRenderer(canvas); await renderer.loadScene(opts.scene);
    const flats = opts.scene.surfaces.map(() => new OffscreenCanvas(1024, 1024));
    const animated = opts.scene.surfaces.map(surface => surface.elements.some(el => el.media.kind === 'video'));
    const renderFrame = (filmFrame = 0) => {
      for (let i = 0; i < opts.scene.surfaces.length; i++) {
        if (!animated[i] && filmFrame > 0) continue;
        if (renderSurfaceElementsToCanvas(flats[i], opts.scene.surfaces[i], sources, 1536, 'high')) renderer!.uploadSurfaceMedia(i, flats[i], true);
      }
      renderer!.render(opts.scene, { viewRect: getActiveSceneViewRect(opts.scene, { forExport: true }), supersample: false, transparentBg: false, filmFrame });
    };
    if (config) {
      const [{ Muxer: Mp4Muxer, ArrayBufferTarget: Mp4Target }, { Muxer: WebmMuxer, ArrayBufferTarget: WebmTarget }] =
        await Promise.all([import('mp4-muxer'), import('webm-muxer')]);
      const mp4Target = opts.format === 'mp4' ? new Mp4Target() : null;
      const webmTarget = opts.format === 'webm' ? new WebmTarget() : null;
      const mp4 = mp4Target ? new Mp4Muxer({ target: mp4Target, video: { codec: 'avc', width, height }, fastStart: 'in-memory', firstTimestampBehavior: 'offset' }) : null;
      const webm = webmTarget ? new WebmMuxer({ target: webmTarget, video: { codec: config.codec === 'vp8' ? 'V_VP8' : 'V_VP9', width, height, frameRate: fps }, firstTimestampBehavior: 'offset' }) : null;
      let failure: Error | null = null;
      encoder = new VideoEncoder({ output: (chunk, meta) => { try { if (mp4) mp4.addVideoChunk(chunk, meta); else webm!.addVideoChunk(chunk, meta); } catch (e) { failure = e instanceof Error ? e : new Error(String(e)); } }, error: (e) => { failure = e; } });
      encoder.configure(config);
      const count = Math.ceil(duration * fps);
      for (let f = 0; f < count; f++) {
        if (failure) throw failure;
        await Promise.all(videos.map((video) => new Promise<void>((resolve, reject) => {
          const target = Number.isFinite(video.duration) && video.duration > 0 ? Math.min((f / fps) % video.duration, Math.max(0, video.duration - 0.001)) : f / fps;
          if (Math.abs(video.currentTime - target) < 0.0005 && video.readyState >= 2) { resolve(); return; }
          const timeout = window.setTimeout(() => finish(new Error('Video seek timed out. Try a shorter H.264 video.')), 10000);
          const done = () => finish();
          function finish(error?: Error) { window.clearTimeout(timeout); video.removeEventListener('seeked', done); error ? reject(error) : resolve(); }
          video.addEventListener('seeked', done, { once: true }); video.currentTime = target;
        })));
        while (encoder.encodeQueueSize > 5) { if (failure) throw failure; await new Promise((r) => setTimeout(r, 4)); }
        renderFrame(f);
        const frame = new VideoFrame(canvas, { timestamp: Math.round(f * 1_000_000 / fps), duration: Math.round(1_000_000 / fps) });
        try { encoder.encode(frame, { keyFrame: f % (fps * 2) === 0 }); } finally { frame.close(); }
        opts.onProgress?.(Math.round((f + 1) / count * 94));
      }
      await encoder.flush(); if (failure) throw failure;
      if (mp4) mp4.finalize(); else webm!.finalize();
      const buffer = mp4Target?.buffer ?? webmTarget!.buffer;
      if (!buffer?.byteLength) throw new Error('Video encoder produced an empty file.');
      opts.onProgress?.(100);
      return { blob: new Blob([buffer], { type: opts.format === 'mp4' ? 'video/mp4' : 'video/webm' }), width, height, ext: opts.format };
    }
    renderFrame(); stream = canvas.captureStream(fps);
    const recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 16_000_000 });
    const chunks: BlobPart[] = [];
    const done = new Promise<Blob>((resolve, reject) => {
      recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
      recorder.onstop = () => resolve(new Blob(chunks, { type: mime }));
      recorder.onerror = () => reject(new Error('Video recording failed.'));
    });
    await Promise.all(videos.map(async (video) => { video.currentTime = 0; video.loop = true; await video.play(); }));
    recorder.start(250);
    const start = performance.now();
    await new Promise<void>((resolve) => {
      const tick = () => { const elapsed = (performance.now() - start) / 1000; renderFrame(); opts.onProgress?.(Math.min(95, Math.round(elapsed / duration * 95))); if (elapsed >= duration) { recorder.stop(); resolve(); } else requestAnimationFrame(tick); };
      tick();
    });
    const blob = await done;
    if (!blob.size) throw new Error('Video recording produced an empty file.');
    opts.onProgress?.(100); return { blob, width, height, ext: opts.format };
  } finally {
    if (encoder && encoder.state !== 'closed') encoder.close();
    renderer?.dispose(); stream?.getTracks().forEach((track) => track.stop());
    videos.forEach((video) => { video.pause(); video.removeAttribute('src'); video.load(); video.remove(); });
  }
}

export function triggerBrowserDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
