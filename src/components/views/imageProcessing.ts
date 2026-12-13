import { notify } from '../../store/useNotificationStore';
import { requestAiConsent } from '../../store/useAiConsent';
import { create } from 'zustand';
import { beginLoad, useAppStore } from '../../store/useAppStore';
import { createBatchProgress, processBatch, type BatchIssue, type BatchDecision } from '../../engine/imageBatch';
import { checkProjectSize } from '../../engine/projectLimits';
import { ensureGeminiAccess, GeminiAccessError, upscaleNanoBananaAsync } from '../../engine/gemini/client';
import { releaseSceneUrls } from '../../engine/project';
import { imagePixels, loadImageDimensions } from '../../engine/imageUtils';
import { preload3D } from '../studio/LeftArtworkCanvas';
import { waitForSmoothProgress100 } from './ProgressView';
import type { MockupScene, ProgressFrame, ProgressInfo } from '../../types/mockup';

interface Paused extends BatchIssue {
  master?: Blob;
  resolve: (choice: BatchDecision) => void;
}
export const useBatchPause = create<{ issue?: Paused }>(() => ({}));

/** Owned by the processing stage, not the source view which unmounts on submit. */
function pause(issue: BatchIssue, master?: Blob): Promise<BatchDecision> {
  return new Promise(resolve => {
    function finish(choice: BatchDecision) {
      if (useBatchPause.getState().issue?.resolve !== finish) return;
      unsubscribe();
      useBatchPause.setState({ issue: undefined });
      resolve(choice);
    }
    const unsubscribe = useAppStore.subscribe(state => {
      if (state.stage !== 'processing_final') finish('cancel');
    });
    useBatchPause.setState({ issue: { ...issue, master, resolve: finish } });
  });
}

export async function startImageProcessing(inputs: Blob[]) {
  const state = useAppStore.getState();
  if (!inputs.length || (state.stage !== 'load' && state.stage !== 'select_variation')) return;
  const { apiKey, stage, targetResolution, setProgress, setStage, setApiModalOpen, setErrorMessage } = state;
  try { checkProjectSize(inputs.length); }
  catch (error) { setErrorMessage((error as Error).message); return; }
  if (!apiKey) { setApiModalOpen(true); return; }

  if (!await requestAiConsent() || useAppStore.getState().stage !== stage) return;
  const fromTiles = stage === 'select_variation';
  setErrorMessage(null);
  setProgress({ percent: 1, label: 'Checking\nmodel access' });
  setStage('processing_final');
  const current = beginLoad();
  const controller = new AbortController();
  const unsubscribe = useAppStore.subscribe(() => {
    if (!current()) controller.abort();
  });
  const showFrame = (blob: Blob, kind: ProgressFrame['kind'] = 'photo') => {
    if (current()) useAppStore.setState({ progressFrame: { blob, kind } });
  };
  const release = (scene: MockupScene) => releaseSceneUrls(scene, useAppStore.getState().scenes);
  let ready: MockupScene[] = [];
  const batchProgress = createBatchProgress(inputs.length, targetResolution);
  const progress = (index: number, info?: ProgressInfo) => {
    if (current()) setProgress(batchProgress(index, info));
  };
  try {
    await ensureGeminiAccess(apiKey);
    if (!current()) return;
    const { buildSceneFromPhoto, realizeMasterFromVariation } = await import('../../engine/gemini/pipeline');
    ready = await processBatch({
      inputs, active: current, release, decide: pause, onSkip: index => progress(index),
      prepare: async (blob, index) => {
        progress(index, { percent: 1, label: inputs.length === 1 ? 'Preparing your image' : 'Preparing your images' });
        if (fromTiles) {
          return realizeMasterFromVariation({
            apiKey, tileBlob: blob, active: current, aspectRatio: state.aspectRatio,
            resolution: targetResolution, onPreview: showFrame,
            onProgress: p => progress(index, { ...p, percent: p.percent * .55 }),
          });
        }
        const dimensions = await loadImageDimensions(blob);
        if (!current() || Math.max(dimensions.width, dimensions.height) >= (targetResolution === '8K' ? 8192 : 4096)) return blob;
        progress(index, { percent: 4, label: 'Building\nfine detail' });
        return upscaleNanoBananaAsync({
          apiKey, imageBlob: blob, targetSize: targetResolution,
          prepareImage: async () => {
            const pixels = await imagePixels(blob, 8192);
            if (!current()) throw new DOMException('Processing cancelled', 'AbortError');
            return pixels;
          },
        });
      },
      process: (masterBlob, index) => {
        showFrame(masterBlob);
        return buildSceneFromPhoto({
          apiKey, masterBlob, active: current, signal: controller.signal,
          progressBase: fromTiles ? 55 : 20, onProgress: p => progress(index, p),
          onPass: (kind, blob) => showFrame(blob, kind),
        });
      },
    });
    if (!current()) return;
    if (!ready.length) { setStage(stage); return; }
    if (ready[0].geometryMode === 'multi_face_3d') void preload3D();
    const count = ready.length;
    setProgress({ percent: 100, label: 'Opening\nthe studio', detail: `${count} of ${inputs.length} ready` });
    await waitForSmoothProgress100(setProgress);
    if (!current()) return;
    state.openProjectInStudio({
      scenes: ready, activeSceneId: ready[0].id, layout: 'carousel',
    }, { markUnsaved: true });
    const failed=ready.filter(s=>Object.keys(s.layers.perception?.errors ?? {}).length);
    if(failed.length) notify('Some maps could not be prepared. Open Layers to inspect and retry them.', 'error');
    ready = [];
  } catch (error) {
    if (!current()) return;
    setErrorMessage(error instanceof Error ? error.message : 'Could not prepare images.');
    setStage(stage, { keepError: true });
    if (error instanceof GeminiAccessError && error.kind !== 'network') setApiModalOpen(true);
  } finally {
    unsubscribe();
    ready.forEach(release);
  }
}
