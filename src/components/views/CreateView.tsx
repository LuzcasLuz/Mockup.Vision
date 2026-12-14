import { requestAiConsent } from '../../store/useAiConsent';
import { subjectFromText } from '../../engine/progressSubject';
import React, { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { beginLoad, useAppStore } from '../../store/useAppStore';
import { ensureGeminiAccess, GeminiAccessError } from '../../engine/gemini/client';
import { notify } from '../../store/useNotificationStore';
import { imagePixels, isImageFile } from '../../engine/imageUtils';
import { Icon } from '../Icons';
import { useIsMobile, useTrayLayout } from '../../hooks/useIsMobile';
import { useFileDragState } from '../../hooks/useFileDragState';
import { VerticalTactileSlider } from '../ui/TactileSlider';
import { ResponsivePanel } from '../ui/ResponsivePanel';
import { IconButton, PillButton } from '../ui/Controls';
import { designTokens } from '../../design/tokens';
import { SelectionDeck, type SelectionOption } from '../SelectionDeck';
import { waitForSmoothProgress100 } from './ProgressView';
import { SNAP_TAP, useMatchCut } from '../motionConfig';
import type { AspectRatioOption } from '../../types/mockup';

const ASPECT_OPTIONS: SelectionOption<AspectRatioOption>[] = ['4:3', '3:4', '1:1', '4:5', '16:9', '9:16'].map((value) => ({ value: value as AspectRatioOption, label: value }));

export const CreateView: React.FC<{ draftRef: React.RefObject<string> }> = ({ draftRef }) => {
  const isMobile = useIsMobile();
  const cut = useMatchCut();
  const trayLayout = useTrayLayout();
  const { apiKey, apiModalOpen, setApiModalOpen, aspectRatio, setAspectRatio,
    referenceImages, setReferenceImages, variationStrength, setVariationStrength, setStage, setProgress, setVariations, setErrorMessage } = useAppStore();
  // Unsent text survives Back/Forward only in this tab, outside history and the project store.
  const [draft, setDraftText] = useState(() => draftRef.current);
  const setDraft = (text: string) => {
    draftRef.current = text;
    setDraftText(text);
  };
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [dragDepth, dragging, setDragging] = useFileDragState(false);
  const [dropped, setDropped] = useState(false);
  const [aspectOpen, setAspectOpen] = useState(false);
  const [variationOpen, setVariationOpen] = useState(false);
  const canSubmit = draft.trim().length > 0;

  useEffect(() => {
    if (apiModalOpen) return;
    const timer = window.setTimeout(() => textareaRef.current?.focus({ preventScroll: true }), 100);
    return () => window.clearTimeout(timer);
  }, [apiModalOpen]);

  const addReferences = (files: File[]) => {
    const images = files.filter(isImageFile);
    const existing = useAppStore.getState().referenceImages;
    const unique = images.filter((f) => !existing.some((r) => r.name === f.name && r.blob.size === f.size));
    if (existing.length + unique.length > 6) notify('Up to 6 reference images', 'info');
    const additions = unique.slice(0, 6 - existing.length).map((blob) => ({ id: crypto.randomUUID(), blob, name: blob.name, url: URL.createObjectURL(blob) }));
    if (!images.length) { notify('Choose image files for your references.', 'error'); return; }
    setReferenceImages([...existing, ...additions]);
    setDropped(true);
    window.setTimeout(() => setDropped(false), 250);
  };

  const handleSubmit = async () => {
    if (!canSubmit || useAppStore.getState().stage !== 'create') return;
    if (!apiKey) { setApiModalOpen(true); return; }
    if (!await requestAiConsent() || useAppStore.getState().stage !== 'create') return;
    setErrorMessage(null);
    const subject = subjectFromText(draft);
    setProgress({ percent: 3, label: 'Creating 16 previews', subject });
    setDraft('');
    setStage('generating_previews');
    const current = beginLoad();
    try {
      await ensureGeminiAccess(apiKey);
      if (!current()) return;
      const { generateVariations } = await import('../../engine/gemini/pipeline');
      if (!current()) return;
      const images = await Promise.all(referenceImages.map(r => imagePixels(r.blob, 2048)));
      if (!current()) return;
      const tiles = await generateVariations({ apiKey, prompt: draft.trim(), aspectRatio,
        referenceImages: images, variationStrength,
        onPreview: blob => { if (current()) useAppStore.setState({ progressFrame: { blob, kind: 'preview' } }); },
        onProgress: info => { if (current()) setProgress({ ...info, subject }); } });
      if (current()) await waitForSmoothProgress100(setProgress);
      if (!current()) {
        tiles.forEach(tile => URL.revokeObjectURL(tile.url));
        return;
      }
      setVariations(tiles.map(tile => ({ ...tile, subject }))); setStage('select_variation');
    } catch (err) {
      if (!current()) return;
      setErrorMessage(err instanceof Error ? err.message : 'Could not generate previews.');
      setStage('create', { keepError: true });
      if (err instanceof GeminiAccessError && err.kind !== 'network') setApiModalOpen(true);
    }
  };

  return <motion.div {...cut.page}
    onPointerDown={() => { setAspectOpen(false); setVariationOpen(false); }}
    onDragEnter={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); dragDepth.current++; setDragging(true); } }}
    onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } }}
    onDragLeave={(e) => { e.preventDefault(); dragDepth.current = Math.max(0, dragDepth.current - 1); if (!dragDepth.current) setDragging(false); }}
    onDrop={(e) => { e.preventDefault(); addReferences(Array.from(e.dataTransfer.files)); }}
    className="mobile-page create-view absolute inset-0 flex flex-col bg-white md:p-[var(--ui-space-6)]" style={{ paddingBottom: isMobile ? undefined : 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
    <motion.div animate={{ scale: dragging ? 0.975 : dropped ? 0.99 : 1 }} transition={{ type: 'spring', stiffness: 450, damping: 28 }} className="flex-1 flex flex-col min-h-0 origin-center">
      <textarea ref={textareaRef} autoComplete="off" autoCorrect="off" spellCheck={false} translate="no" value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); void handleSubmit(); } }}
        placeholder="Describe your mockup scene…" aria-label="Describe your mockup scene" enterKeyHint="send"
        className="w-full flex-1 min-h-24 resize-none bg-transparent border-0 outline-none font-display ui-type-prompt text-[var(--ui-color-ink)] placeholder:text-[var(--ui-color-placeholder)]" />
      {referenceImages.length > 0 && <div className="create-references flex flex-wrap gap-[var(--ui-space-2)]  pb-[var(--ui-space-5)]  pt-[var(--ui-space-4)] " aria-label="Reference images">
        <AnimatePresence>{referenceImages.map((ref, i) => <motion.div key={ref.id} layout initial={{ scale: 0.6, rotate: -8, opacity: 0 }} animate={{ scale: 1, rotate: 0, opacity: 1 }} exit={{ scale: 0.7, opacity: 0 }} whileHover={{ y: -4, rotate: i % 2 ? 2 : -2 }} className="relative ui-reference">
          <img src={ref.url} alt={ref.name} draggable={false} className="w-full h-full object-cover rounded-xl" />
          <button onClick={() => { setReferenceImages(referenceImages.filter((r) => r.id !== ref.id)); URL.revokeObjectURL(ref.url); }} aria-label={`Remove ${ref.name}`} className="btn-tactile absolute -right-1 -top-1 w-6 h-6 bg-[var(--ui-color-ink)] text-white rounded-full flex items-center justify-center cursor-pointer"><Icon name="close" size="compact" /></button>
        </motion.div>)}</AnimatePresence>
      </div>}
    </motion.div>
    {dragging && <motion.div {...cut.label} className="pointer-events-none absolute inset-3 bg-[var(--ui-color-neutral)]/95 z-20 rounded-3xl flex flex-col items-center justify-center gap-[var(--ui-space-3)]  text-[var(--ui-color-ink)]">
      <Icon name="reference" size="display" /><span className="font-display ui-type-wordmark">Drop your references</span><span className="font-ui ui-type-body opacity-50">{referenceImages.length}/6 · same object</span>
    </motion.div>}
    <div className="flex items-end justify-between gap-[var(--ui-space-3)]  pt-[var(--ui-space-3)] ">
      <div className="flex items-center gap-[var(--ui-space-2)]  md:gap-[var(--ui-space-3)] " onPointerDown={(e) => e.stopPropagation()}>
        <input ref={fileInputRef} type="file" multiple accept="image/*" className="hidden" onChange={(e) => { addReferences(Array.from(e.target.files ?? [])); e.target.value = ''; }} />
        <IconButton size="trigger" tone="light" onClick={() => fileInputRef.current?.click()} aria-label="Add up to 6 reference images" title="References · up to 6 images of the same object" className="relative"><Icon name="reference" size="trigger" />{referenceImages.length > 0 && <span className="ui-badge absolute -right-1 -top-1">{referenceImages.length}</span>}</IconButton>
        <div className="relative"><SelectionDeck open={aspectOpen} onClose={() => setAspectOpen(false)} title="Aspect ratio" options={ASPECT_OPTIONS} value={aspectRatio} onSelect={setAspectRatio} theme="light" widthClass="w-[260px]" />
          <PillButton tone="light" size="trigger" active={aspectOpen} onClick={() => { setAspectOpen(!aspectOpen); setVariationOpen(false); }} aria-label="Aspect ratio" aria-expanded={aspectOpen} aria-haspopup={trayLayout ? 'dialog' : 'listbox'} className="min-w-[var(--ui-control-choice-width)] font-display ui-type-choice">{aspectRatio}</PillButton>
        </div>
        <div className="relative">
          <ResponsivePanel open={variationOpen} onDismiss={() => setVariationOpen(false)}
            label="Variation amount" tone={trayLayout ? 'light' : 'dark'}
            desktop={{ className: 'create-variation absolute bottom-[calc(100%+var(--ui-space-3))] right-0 z-30 w-[var(--ui-panel-narrow-width)] flex justify-center' }}>
            {trayLayout ? (
              <label className="variation-control">
                <span className="font-display ui-type-choice">Variation</span>
                <span className="tabular-nums-strict">{Math.round(variationStrength * 100)}%</span>
                <input type="range" aria-label="Variation amount" min={0} max={1} step={0.01}
                  value={variationStrength} onChange={(e) => setVariationStrength(e.target.valueAsNumber)}
                  onDoubleClick={() => setVariationStrength(0.55)} />
              </label>
            ) : (
              <VerticalTactileSlider spec={{ key: 'variation', label: 'Variation', ariaLabel: 'Variation amount', value: variationStrength, defaultValue: 0.55, min: 0, max: 1, step: 0.01, formatValue: (value) => `${Math.round(value * 100)}%`, onChange: setVariationStrength }}
                panelDark={designTokens.color.panel} trackMid={designTokens.color.track} accentLight={designTokens.color.accent} compact={false} onStartGesture={() => {}} />
            )}
          </ResponsivePanel>
          <IconButton size="trigger" tone="light" active={variationOpen} onClick={() => { setVariationOpen(!variationOpen); setAspectOpen(false); }} aria-label="Variation amount" title="Variation amount" aria-expanded={variationOpen} ><Icon name="variation" size="trigger" /></IconButton>
        </div>
      </div>
      <motion.button
        whileTap={canSubmit ? { scale: 0.92 } : undefined}
        transition={SNAP_TAP}
        disabled={!canSubmit}
        onClick={() => void handleSubmit()}
        aria-label="Generate 16 previews"
        title={canSubmit ? '16 previews · ⌘ Enter' : undefined}
        data-tone="light"
        data-size="trigger"
        data-primary={canSubmit}
        className="ui-pill"
      >
        <Icon name="forward" size="trigger" />
      </motion.button>
    </div>
  </motion.div>;
};
