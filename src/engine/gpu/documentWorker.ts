import { renderDocument, type DocumentRender } from './exporter';

const worker = self as unknown as DedicatedWorkerGlobalScope;

worker.onmessage = async ({ data }: MessageEvent<DocumentRender>) => {
  if (typeof OffscreenCanvas === 'undefined' || typeof WebGL2RenderingContext === 'undefined') {
    worker.postMessage({ unsupported: true });
    return;
  }
  try {
    const scenes = data.scenes ?? [data.scene];
    if (data.kind === 'psd' && typeof FontFace !== 'undefined' && worker.fonts &&
        (data.includeArtwork === false || scenes.some(s => s.surfaces.some(f => !f.elements.length)))) {
      // Blank Smart Objects contain a typeset placement guide. Workers have their own font set.
      const font = new FontFace('Google Sans Flex', 'url(/fonts/GoogleSansFlex.ttf)');
      await font.load().then(face => worker.fonts.add(face), () => {});
    }
    const blob = await renderDocument({ ...data, onProgress: percent => worker.postMessage({ percent }) });
    worker.postMessage({ blob });
  } catch (error) {
    // Some browsers expose WebGL2 but cannot create a worker context.
    if (error instanceof Error && error.message.startsWith('WebGL2 is required')) {
      worker.postMessage({ unsupported: true });
    } else {
      worker.postMessage({ error: error instanceof Error ? error.message : 'Export failed.' });
    }
  }
};
