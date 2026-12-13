import { useLayoutEffect, useRef } from 'react';
import { useReducedMotion } from 'motion/react';
import { useAppStore } from '../../store/useAppStore';
import type { ProgressFrame } from '../../types/mockup';

const VISIBLE = 5;
const PREVIEW_SIZE = 360;

// Retain only small display pixels. The originals belong to the batch and Studio.
async function thumbnail({ blob, kind }: ProgressFrame) {
  const bitmap = await createImageBitmap(blob, { resizeWidth: PREVIEW_SIZE });
  try {
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, PREVIEW_SIZE / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.dataset.pass = kind;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    if (kind === 'mask') {
      ctx.globalCompositeOperation = 'source-in';
      ctx.fillStyle = 'white';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    return canvas;
  } finally {
    bitmap.close();
  }
}

export function ProgressStack() {
  const host = useRef<HTMLDivElement>(null);
  const reduced = useReducedMotion();
  useLayoutEffect(() => {
    const stack = host.current!;
    const pending: ProgressFrame[] = [];
    const seen = new WeakSet<Blob>();
    let stopped = false;
    let busy = false;
    let timer = 0;

    // Decode in arrival order. Faster bursts overlap without blocking the pipeline.
    async function next() {
      const frame = pending.shift();
      busy = !!frame;
      if (!frame) return;
      const card = await thumbnail(frame).catch(() => undefined);
      if (stopped) return;
      if (card) {
        stack.append(card);
        if (stack.childElementCount > VISIBLE) stack.firstElementChild?.remove();
      }
      const interval = reduced ? 0 : Math.max(30, 65 - pending.length * 5);
      timer = window.setTimeout(next, interval);
    }

    function enqueue(blob: Blob, kind: ProgressFrame['kind'] = 'photo') {
      if (seen.has(blob)) return; // A retry can return an already displayed map.
      seen.add(blob);
      pending.push({ blob, kind });
      if (pending.length > 16) pending.shift();
      if (!busy) void next();
    }

    const state = useAppStore.getState();
    if (state.stage === 'generating_previews') {
      state.referenceImages.forEach(image => enqueue(image.blob));
    } else if (state.previousStage === 'select_variation') {
      for (const id of state.selectedVariationIds) {
        const tile = state.variations.find(item => item.id === id);
        if (tile) enqueue(tile.blob);
      }
    } else if (state.pendingLoad) {
      const { files, file } = state.pendingLoad;
      (files ?? [file]).forEach(image => enqueue(image));
    }
    if (state.progressFrame) enqueue(state.progressFrame.blob, state.progressFrame.kind);
    // Subscribe directly so simultaneous map completions aren't batched into one React render.
    const unsubscribe = useAppStore.subscribe(({ progressFrame }, previous) => {
      if (progressFrame && progressFrame !== previous.progressFrame) enqueue(progressFrame.blob, progressFrame.kind);
    });
    return () => {
      stopped = true;
      unsubscribe();
      window.clearTimeout(timer);
      pending.length = 0;
      stack.replaceChildren();
    };
  }, [reduced]);

  return <div ref={host} aria-hidden className="progress-stack pointer-events-none select-none" />;
}
