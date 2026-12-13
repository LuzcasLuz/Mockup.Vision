import React, { useState } from 'react';
import { motion } from 'motion/react';
import { useTrayLayout } from '../../hooks/useIsMobile';
import { useAppStore } from '../../store/useAppStore';
import { startImageProcessing } from './imageProcessing';
import { Icon } from '../Icons';
import { SelectionDeck, type SelectionOption } from '../SelectionDeck';
import { VariationWall } from './VariationWall';
import { SNAP_TAP, useMatchCut } from '../motionConfig';
import type { TargetResolution } from '../../types/mockup';

const RESOLUTION_OPTIONS: SelectionOption<TargetResolution>[] = [
  { value: '4K', label: '4K' },
  { value: '8K', label: '8K' },
];

export const SelectVariationView: React.FC = () => {
  const isMobile = useTrayLayout();
  const cut = useMatchCut();
  const {
    targetResolution, setTargetResolution, variations, selectedVariationIds, toggleVariation,
  } = useAppStore();

  const [resModalOpen, setResModalOpen] = useState(false);
  const selectedTiles = selectedVariationIds
    .map((id) => variations.find((tile) => tile.id === id))
    .filter((tile) => tile !== undefined);

  const count = selectedTiles.length;
  const handleConfirm = () => startImageProcessing(selectedTiles.map(tile => tile.blob));

  return (
    <div
      onPointerDown={() => setResModalOpen(false)}
      className="absolute inset-0 bg-[var(--ui-color-accent)] overflow-hidden select-none"
    >
      <VariationWall variations={variations} selectedIds={selectedVariationIds} onToggle={toggleVariation} />

      <motion.div
        {...cut.page}
        onPointerDown={(e) => e.stopPropagation()}
        style={{ bottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}
        className="absolute right-[var(--ui-layout-mobile-gutter)] md:right-[clamp(24px,3vw,44px)] z-30 flex items-center gap-[var(--ui-space-3)]"
      >
        <div className="relative">
          <motion.button
            whileTap={{ scale: 0.94 }}
            transition={SNAP_TAP}
            onClick={() => setResModalOpen((o) => !o)}
            aria-haspopup={isMobile ? 'dialog' : 'listbox'}
            aria-expanded={resModalOpen}
            aria-label={`Image size, ${targetResolution}`}
            title="Select output resolution"
            className={`h-[var(--ui-control-trigger)] w-[92px] rounded-full ui-type-choice font-display flex items-center justify-center gap-[var(--ui-space-2)] shadow-[0_6px_24px_rgba(0,0,0,0.08)] cursor-pointer transition-colors ${
              resModalOpen
                ? 'bg-[var(--ui-color-ink)] text-white'
                : 'bg-white/90 hover:bg-white text-[var(--ui-color-ink)] backdrop-blur-md'
            }`}
          >
            <span>{targetResolution}</span>
            <Icon name="expand" size="inline" className={resModalOpen ? 'rotate-180' : ''} />
          </motion.button>
          <SelectionDeck
            open={resModalOpen}
            onClose={() => setResModalOpen(false)}
            title="Image size"
            options={RESOLUTION_OPTIONS}
            value={targetResolution}
            onSelect={setTargetResolution}
            columns={2}
            align="right"
            theme="light"
            widthClass="w-48"
          />
        </div>

        <motion.button
          whileTap={count ? { scale: 0.92 } : undefined}
          transition={SNAP_TAP}
          disabled={!count}
          aria-label="Process selected images"
          aria-describedby="selection-count"
          onClick={() => void handleConfirm()}
          title={count ? `Process selection at ${targetResolution}` : 'Choose an image'}
          className="w-[92px] h-[var(--ui-control-trigger)] rounded-full flex items-center justify-center gap-[var(--ui-space-2)] bg-[var(--ui-color-ink)] enabled:hover:bg-black text-white cursor-pointer shadow-[0_8px_24px_rgba(0,0,0,0.2)] transition-opacity disabled:opacity-60 disabled:cursor-not-allowed"
        >
          <span id="selection-count" aria-live="polite" className="font-ui ui-type-choice tabular-nums min-w-[2ch]">
            {count}<span className="sr-only"> {count === 1 ? 'image' : 'images'} selected</span>
          </span>
          <Icon name="forward" size="trigger" />
        </motion.button>
      </motion.div>
    </div>
  );
};
