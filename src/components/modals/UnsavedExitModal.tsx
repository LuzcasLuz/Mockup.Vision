import React, { useEffect, useState } from 'react';
import { motion } from 'motion/react';
import { getCurrentProject, useAppStore } from '../../store/useAppStore';
import { triggerBrowserDownload } from '../../engine/gpu/exporter';
import { exportEditableProject } from '../../engine/gpu/documentExport';
import { ExportButton, useExportProgress } from '../ui/ExportButton';
import { buildSceneMiniPalette } from '../../engine/paletteUtils';
import { ResponsivePanel } from '../ui/ResponsivePanel';
import { ErrorMessage } from '../ErrorMessage';
import { SNAP_TAP } from '../motionConfig';

interface UnsavedExitModalProps {
  mediaByElementId: Map<string, TexImageSource>;
  staticBitmapsByElementId: Map<string, ImageBitmap>;
}

export const UnsavedExitModal: React.FC<UnsavedExitModalProps> = ({
  mediaByElementId,
  staticBitmapsByElementId,
}) => {
  const scene = useAppStore((s) => s.scene);
  const unsavedExitTarget = useAppStore((s) => s.unsavedExitTarget);
  const cancelUnsavedExit = useAppStore((s) => s.cancelUnsavedExit);
  const confirmLeaveWithoutSaving = useAppStore((s) => s.confirmLeaveWithoutSaving);
  const markSceneSaved = useAppStore((s) => s.markSceneSaved);

  const { busy: saving, progress, report, finish, reset } = useExportProgress();
  const [errorText, setErrorText] = useState<string | null>(null);

  const open = Boolean(unsavedExitTarget && scene);

  useEffect(() => {
    if (!open) {
      reset();
      setErrorText(null);
    }
  }, [open]);

  if (!scene) return null;

  const mini = buildSceneMiniPalette(scene.palette);

  const handleSaveMockupAndLeave = async () => {
    if (saving) return;
    report(1);
    setErrorText(null);
    try {
      const { blob, filename } = await exportEditableProject(getCurrentProject(), {
        scene, mediaByElementId, staticBitmapsByElementId, maxDimension: 1024, includeArtwork: true, onProgress: report,
      });
      triggerBrowserDownload(blob, filename);
      markSceneSaved();
      await finish();
      confirmLeaveWithoutSaving();
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : 'Could not save the project.');
      reset();
    }
  };

  return (
    <ResponsivePanel open={open} onDismiss={cancelUnsavedExit} busy={saving} alert
      label="Save changes before leaving" palette={mini} trayClassName="studio-unsaved"
      desktop={{
        portal: true,
        backdrop: 'fixed inset-0 z-[85] bg-black/38 backdrop-blur-[6px]',
        className: 'fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 z-[90] w-[min(var(--ui-panel-wide-width),calc(100vw-28px))] rounded-[var(--ui-radius-panel)] p-[var(--ui-space-6)] font-ui select-none',
      }}>
      <h2
        style={{ color: mini.accent }}
        className="font-display ui-type-title leading-[1.02] tracking-[-0.02em]"
      >
        Save before leaving?
      </h2>

      <ErrorMessage message={errorText} />

      <div className="mt-[var(--ui-space-5)] grid grid-cols-2 gap-[var(--ui-space-3)]">
        <ExportButton progress={progress} onClick={handleSaveMockupAndLeave} className="font-medium">
          Save mockup
        </ExportButton>

        <motion.button
          type="button"
          whileTap={{ scale: 0.97 }}
          transition={SNAP_TAP}
          disabled={saving}
          onClick={confirmLeaveWithoutSaving}
          style={{
            backgroundColor: 'rgba(255, 118, 108, 0.16)',
            color: '#ff9a93',
          }}
          className="ui-pill btn-tactile h-[var(--ui-control-height)] px-[var(--ui-space-4)]  rounded-full ui-type-body font-medium hover:brightness-112 cursor-pointer disabled:opacity-45"
        >
          Discard changes
        </motion.button>
      </div>
    </ResponsivePanel>
  );
};
