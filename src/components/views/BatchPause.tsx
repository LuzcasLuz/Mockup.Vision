import { useEffect, useState } from 'react';
import { triggerBrowserDownload } from '../../engine/gpu/exporter';
import { useAppStore } from '../../store/useAppStore';
import { useBatchPause } from './imageProcessing';
import { ResponsivePanel } from '../ui/ResponsivePanel';
import { PillButton } from '../ui/Controls';

// Vite only. The original pause callback closes over the pre-update client
// and the only copy of the prepared master. On an explicit resume of that
// legacy batch, drop its obsolete header until it pauses or leaves processing.
// No new batch, production build or unrelated URL needs this migration.
function resumeLegacyMaps(batch: typeof useBatchPause) {
  const issue = batch.getState().issue;
  if (!import.meta.hot || !issue || useAppStore.getState().stage !== 'processing_final') return;
  const original = window.fetch;
  const resume: typeof fetch = (url, init) => {
    if (url === 'https://generativelanguage.googleapis.com/v1beta/interactions' &&
        init?.method === 'POST' && init.headers && 'Api-Revision' in init.headers &&
        init.headers['Api-Revision'] === '2026-05-20') {
      delete init.headers['Api-Revision'];
    }
    return original.call(window, url, init);
  };
  const restore = () => {
    if (window.fetch === resume) window.fetch = original;
    stopStage();
    stopPause();
  };
  const stopStage = useAppStore.subscribe(s => { if (s.stage !== 'processing_final') restore(); });
  const stopPause = batch.subscribe(s => { if (s.issue) restore(); });
  window.fetch = resume;
  issue.resolve('retry');
}

export function BatchPause() {
  // An in-flight batch owns its pause store until it finishes, even if Vite
  // refreshes the module that starts new batches.
  const [useCurrentBatch, setBatch] = useState(() => useBatchPause);
  useEffect(() => {
    if (!import.meta.hot || !import.meta.url.includes('?t=') || useBatchPause.getState().issue) return;
    // The original module can still own an unresolved decision after a hot
    // update. Reconnect the controls to it without restarting preparation.
    const original = location.origin + '/src/components/views/imageProcessing.ts';
    void import(/* @vite-ignore */ original).then(({ useBatchPause: previous }) => {
      if (previous.getState().issue) setBatch(() => previous);
    });
  }, []);
  const issue = useCurrentBatch(s => s.issue);
  if (!issue) return null;
  const { index, total, completed, canSkip, message, master, resolve } = issue;
  const legacyMap = import.meta.hot && useCurrentBatch !== useBatchPause &&
    message === 'Google map request interrupted. Check your connection.';
  const title = `Image ${index + 1} of ${total} paused`;
  return <ResponsivePanel open alert label={title} busy onDismiss={() => {}} trayClassName="grid gap-[var(--ui-panel-gap)]"
    desktop={{ portal: true, backdrop: 'fixed inset-0 z-[85] bg-black/40',
      className: 'fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 z-[90] grid gap-[var(--ui-panel-gap)] w-[min(var(--ui-panel-wide-width),calc(100vw-32px))] max-h-[90dvh] overflow-y-auto' }}>
    <h2 className="font-display ui-type-title">{title}</h2>
    <p className="ui-type-body break-words max-h-[25dvh] overflow-auto">{legacyMap
      ? 'Google blocked a request header. Resume with the corrected request to keep your prepared photo. Only the remaining maps will be requested.'
      : message}</p>
    {completed > 0 && <p className="opacity-75">{completed} ready. Retrying keeps the finished images.</p>}
    <PillButton primary autoFocus onClick={() => legacyMap ? resumeLegacyMaps(useCurrentBatch) : resolve('retry')}>
      {legacyMap ? 'Resume maps' : 'Retry and continue'}
    </PillButton>
    {master && <PillButton onClick={() => {
      const type = master.type.match(/^image\/(png|jpe?g|webp|gif|heic|heif|avif|bmp)$/i)?.[1];
      triggerBrowserDownload(master, `mockup-photo-${index + 1}${type ? '.' + type : ''}`);
    }}>Save prepared photo</PillButton>}
    {canSkip && <PillButton onClick={() => resolve('skip')}>Skip this image</PillButton>}
    {completed > 0
      ? <PillButton onClick={() => resolve('open')}>Open {completed} finished {completed === 1 ? 'image' : 'images'}</PillButton>
      : <PillButton onClick={() => resolve('cancel')}>Back to selection</PillButton>}
  </ResponsivePanel>;
}
