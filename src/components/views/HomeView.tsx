import React, { useRef } from 'react';
import { motion } from 'motion/react';
import { useAppStore } from '../../store/useAppStore';
import { LOAD_FILE_ACCEPT } from '../../engine/fileName';
import { useFileDragState } from '../../hooks/useFileDragState';
import type { FileLoader } from '../../hooks/useLoadFiles';
import { LoadingView } from '../ui/DeferredView';
import { useIsMobile } from '../../hooks/useIsMobile';
import { MATCH_CUT_IN, MATCH_CUT_SPLIT, useMatchCut } from '../motionConfig';

export const HomeView: React.FC<FileLoader> = ({ handleFiles, reading, openingExample }) => {
  const isMobile = useIsMobile();
  const cut = useMatchCut();
  const { previousStage, setStage } = useAppStore();
  const fromSplash = previousStage === 'initial_load';
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [dragDepthRef, isDraggingFile, setIsDraggingFile] = useFileDragState(false);

  const handleDragEnter = (e: React.DragEvent) => {
    e.preventDefault();
    dragDepthRef.current += 1;
    if (e.dataTransfer.types.includes('Files')) {
      setIsDraggingFile(true);
    }
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDraggingFile(false);
    }
  };

  return (
    <motion.div
      initial={fromSplash && !cut.reduced ? (isMobile ? { y: 18 } : { x: 18 }) : cut.page.initial}
      animate={{ x: 0, y: 0, transition: MATCH_CUT_IN }}
      // Carry Home with the widening panel until the prompt fits, then cut at the same offset.
      exit={isMobile || cut.reduced ? undefined : { ...cut.page.initial, transition: MATCH_CUT_SPLIT }}
      onDragEnter={handleDragEnter}
      onDragLeave={handleDragLeave}
      style={{
        paddingBottom: isMobile ? undefined : 'calc(20px + env(safe-area-inset-bottom, 0px))',
      }}
      className={`home-actions absolute inset-0 flex flex-col justify-between select-none transition-colors duration-150 ${
        isMobile
          ? 'mobile-page mobile-home'
          : 'px-[var(--ui-space-5)]  pt-[var(--ui-layout-home-top)]'
      } text-black ${
        isDraggingFile ? 'bg-[#f4f4f4]' : 'bg-white'
      }`}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept={LOAD_FILE_ACCEPT}
        className="hidden"
        onChange={(e) => {
          const f = Array.from(e.target.files ?? []);
          e.target.value = '';
          void handleFiles(f);
        }}
      />

      {reading && <LoadingView label="Opening files" />}

      {/* Top trigger opens the native file picker. */}
      <button
        aria-label="Load mockup"
        disabled={!!openingExample || reading}
        aria-busy={reading}
        onClick={() => fileInputRef.current?.click()}
        className="self-start text-left cursor-pointer"
      >
        <span
          className={`block font-display font-normal ui-type-display ${
            isDraggingFile ? 'text-black' : 'text-black hover:text-black/45 active:text-black/55'
          }`}
        >
          Load
          <br />
          mockup
        </span>
      </button>

      {/* Bottom-aligned trigger — fades to nearly white while dragging a file over */}
      <button
        aria-label="Create with Gemini"
        onClick={() => setStage('create')}
        className="self-start text-left cursor-pointer"
      >
        <span
          className={`block font-display font-normal ui-type-display ${
            isDraggingFile
              ? 'text-[#e5e5e5] transition-colors duration-150'
              : 'text-black hover:text-black/45 active:text-black/55'
          }`}
        >
          Create
          <br />
          with Gemini
        </span>
      </button>
    </motion.div>
  );
};
