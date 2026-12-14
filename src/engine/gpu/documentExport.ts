import type { MockupProject } from '../../types/mockup';
import { exportMockupProject } from '../mockupArchive';
import { renderDocument, type DocumentRender } from './exporter';

/** Transfer snapshots only. The editor still owns the live video and original bitmaps. */
async function renderInWorker(options: DocumentRender): Promise<Blob | null> {
  if (typeof Worker === 'undefined') return null;
  const { mediaByElementId, staticBitmapsByElementId, onProgress, ...job } = options;
  const frames = new Map<string, ImageBitmap>();
  let worker: Worker | undefined;
  try {
    if (job.includeArtwork !== false) {
      for (const scene of job.scenes ?? [job.scene]) {
        for (const surface of scene.surfaces) for (const { id } of surface.elements) {
          const source = staticBitmapsByElementId?.get(id) ?? mediaByElementId.get(id);
          if (source && !frames.has(id)) frames.set(id, await createImageBitmap(source));
        }
      }
    }
    const renderer = new Worker(new URL('./documentWorker.ts', import.meta.url), { type: 'module' });
    worker = renderer;
    return await new Promise<Blob | null>((resolve, reject) => {
      renderer.onmessage = ({ data }) => {
        if (data.unsupported) resolve(null);
        else if ('error' in data) reject(new Error(data.error));
        else if ('blob' in data) resolve(data.blob);
        else if ('percent' in data) onProgress?.(data.percent);
      };
      renderer.onerror = renderer.onmessageerror = () => resolve(null);
      renderer.postMessage({ ...job, mediaByElementId: frames }, [...frames.values()]);
    });
  } catch (error) {
    if (error instanceof DOMException) return null;
    throw error;
  } finally {
    worker?.terminate();
    frames.forEach(frame => frame.close());
  }
}

export async function exportDocument(job: DocumentRender) {
  return (await renderInWorker(job)) ?? renderDocument(job);
}

export async function exportEditableProject(project: MockupProject, options: Omit<DocumentRender, 'kind' | 'scenes'>) {
  const { scene, includeArtwork = true, onProgress } = options;
  const previewShare = includeArtwork ? 25 / project.scenes.length : 0;
  const previewPngBlob = includeArtwork ? await exportDocument({
    ...options, kind: 'preview', includeArtwork, onProgress: p => onProgress?.(previewShare * p / 100),
  }) : undefined;
  return exportMockupProject(project, {
    name: scene.name, includeArtwork, previewPngBlob,
    staticBitmapsByElementId: options.staticBitmapsByElementId,
    onProgress: p => onProgress?.(previewShare + (100 - previewShare) * p / 100),
  });
}
