import React, { useEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import { useTrayLayout } from '../../hooks/useIsMobile';
import { useFileDragState } from '../../hooks/useFileDragState';
import type { FileLoader } from '../../hooks/useLoadFiles';
import { LoadingView } from '../ui/DeferredView';
import { useAppStore } from '../../store/useAppStore';
import { LOAD_FILE_ACCEPT } from '../../engine/fileName';
import { recoveryParts } from '../../engine/projectLimits';
import { startImageProcessing } from './imageProcessing';
import { Icon } from '../Icons';
import { SelectionDeck } from '../SelectionDeck';
import { useMatchCut } from '../motionConfig';

export const LoadView: React.FC<FileLoader> = ({ handleFiles, reading: busy }) => {
  const isMobile = useTrayLayout();
  const cut = useMatchCut();
  const { pendingLoad, setStage, targetResolution, setTargetResolution } = useAppStore();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [dragDepth, dragging, setDragging] = useFileDragState(false);
  const [qualityOpen, setQualityOpen] = useState(false);
  useEffect(() => {
    if (!pendingLoad && useAppStore.getState().stage === 'load') setStage('home');
  }, [pendingLoad, setStage]);
  const files = pendingLoad?.files ?? (pendingLoad ? [pendingLoad.file] : []);
  const [part, setPart] = useState(0);
  useEffect(() => setPart(0), [pendingLoad]);
  const parts = recoveryParts(pendingLoad?.imageCount ?? files.length);
  const recovering = parts.length > 1;
  const handleContinue = async () => {
    if (busy || !pendingLoad || useAppStore.getState().stage !== 'load') return;
    if (pendingLoad.kind === 'mockup') {
      return handleFiles(files, part);
    }
    await startImageProcessing(files);
  };
  if (!pendingLoad) return null;
  return <motion.div {...cut.page} onPointerDown={() => setQualityOpen(false)}
    onDragEnter={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); dragDepth.current++; setDragging(true); } }}
    onDragLeave={() => { dragDepth.current = Math.max(0, dragDepth.current - 1); if (!dragDepth.current) setDragging(false); }}
    className={`mobile-page absolute inset-0 flex flex-col md:p-[var(--ui-space-5)] select-none ${dragging ? 'bg-[var(--ui-color-neutral)]' : 'bg-white'}`}>
    <input ref={fileInputRef} type="file" disabled={busy} multiple accept={LOAD_FILE_ACCEPT} className="hidden" onChange={(e) => { void handleFiles(Array.from(e.target.files ?? [])); e.target.value = ''; }} />
    <div className="flex justify-end font-ui ui-type-caption">
      <button disabled={busy} onClick={() => fileInputRef.current?.click()} className="btn-tactile h-11 px-[var(--ui-space-5)] rounded-full bg-[var(--ui-color-neutral)] text-[var(--ui-color-ink)] cursor-pointer">Change</button>
    </div>
    <motion.div animate={{ scale: dragging ? 0.96 : 1 }} className="relative flex-1 min-h-0 flex items-center justify-center overflow-auto py-[var(--ui-space-6)]">
      {files.length > 1 ? <div className="studio-masonry w-full max-w-xl my-auto">{pendingLoad.previewUrls.map((url, i) => <img key={url} src={url} alt={files[i]?.name ?? ''} className="w-full rounded-xl" />)}</div> : <img src={pendingLoad.previewUrls[0]} alt={pendingLoad.title} className="max-w-full max-h-full object-contain rounded-xl" />}
    </motion.div>
    {recovering && <div className="mb-[var(--ui-space-4)] flex flex-col gap-[var(--ui-space-2)]">
      <label htmlFor="part" className="ui-type-body text-[var(--ui-color-ink)]">Open this large project in parts. Save each part separately, then reopen the original for the next one.</label>
      <select id="part" aria-label="Images to recover" className="ui-field" data-tone="light" disabled={busy}
        value={part} onChange={e => setPart(Number(e.target.value))}>
        {parts.map(({ start, label }, i) => <option key={start} value={i}>{label}</option>)}
      </select>
    </div>}
    <div className="flex items-center gap-[var(--ui-space-4)]">
      {pendingLoad.kind === 'mockup' ? (
        <p className="font-ui ui-type-body text-black/65 truncate" title={pendingLoad.file.name}>{pendingLoad.file.name}</p>
      ) : files.length > 1 && (
        <p className="font-ui ui-type-body text-black/65">Use photos of the same object.</p>
      )}
      <div className="ml-auto flex gap-[var(--ui-space-3)] items-center" onPointerDown={(e) => e.stopPropagation()}>
        {pendingLoad.kind === 'image' && (
          <div className="relative">
            <SelectionDeck open={qualityOpen} onClose={() => setQualityOpen(false)} title="Quality"
              options={[{ value: '4K', label: '4K' }, { value: '8K', label: '8K' }]} value={targetResolution}
              onSelect={setTargetResolution} columns={2} align="right" theme="light" widthClass="w-48" />
            <button onClick={() => setQualityOpen(!qualityOpen)}
              className="btn-tactile h-14 px-[var(--ui-space-5)] rounded-full bg-[var(--ui-color-neutral)] text-[var(--ui-color-ink)] font-display ui-type-choice cursor-pointer"
              aria-label="Import quality" aria-expanded={qualityOpen} aria-haspopup={isMobile ? 'dialog' : 'listbox'}>
              {targetResolution}
            </button>
          </div>
        )}
        <button disabled={busy} aria-busy={busy} onClick={() => void handleContinue()} aria-label={pendingLoad.kind === 'mockup' ? 'Open project' : 'Process selected images'}
          className="btn-tactile relative w-[var(--ui-control-trigger)] h-[var(--ui-control-trigger)] rounded-full bg-[var(--ui-color-ink)] text-white flex items-center justify-center cursor-pointer">
          {busy ? <LoadingView label="Opening files"><Icon name="forward" size="trigger" /></LoadingView> : <Icon name="forward" size="trigger" />}
        </button>
      </div>
    </div>
  </motion.div>;
};
