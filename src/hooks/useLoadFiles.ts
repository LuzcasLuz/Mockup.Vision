import { useCallback, useEffect, useRef, useState } from 'react';
import { MOCKUP_FILE_EXTENSION } from '../engine/fileName';
import { isImageFile } from '../engine/imageUtils';
import {
  importMockupProject, isMockupArchiveFile, peekMockupArchive, ProjectRecoveryRequired,
} from '../engine/mockupArchive';
import { releaseSceneUrls } from '../engine/project';
import { checkProjectSize } from '../engine/projectLimits';
import { useAiConsent } from '../store/useAiConsent';
import { beginLoad, useAppStore } from '../store/useAppStore';

export type FileLoader = ReturnType<typeof useLoadFiles>;

/** Examples, file pickers and window drops share one request sequence across views. */
export function useLoadFiles() {
  const [reading, setReading] = useState(false);
  const latest = useRef(0);

  const [openingExample, setOpeningExample] = useState<string>();
  const openExample = async (id: string) => {
    if (openingExample || reading || useAppStore.getState().stage !== 'home') return;
    const current = beginLoad();
    setOpeningExample(id);
    try {
      const response = await fetch(`/examples/${id}${MOCKUP_FILE_EXTENSION}`);
      if (!response.ok) throw new Error();
      const blob = await response.blob();
      if (!current()) return;
      const project = await importMockupProject(blob);
      if (!current()) {
        for (const scene of project.scenes) releaseSceneUrls(scene, []);
        return;
      }
      useAppStore.getState().openProjectInStudio(project, { previewOnly: true });
    } catch {
      if (current()) useAppStore.getState().setErrorMessage('Could not open this example. Try again or choose another one.');
    } finally {
      setOpeningExample(undefined);
    }
  };

  const handleFiles = useCallback(async (incoming: File[], partIndex?: number) => {
    if (!incoming.length) return;
    const archive = incoming.find(isMockupArchiveFile);
    const state = useAppStore.getState();
    if (state.stage === 'initial_load') state.setStage('home');
    const id = ++latest.current;
    const active = beginLoad({ preserveProcessing: true });
    const current = () => id === latest.current && active();
    setReading(true);
    let urls: string[] = [];
    try {
      if (archive) {
        try {
          const project = await importMockupProject(archive, partIndex);
          if (!current()) {
            for (const scene of project.scenes) releaseSceneUrls(scene, []);
            return;
          }
          useAiConsent.getState().decide?.(false);
          if (partIndex === undefined) state.requestOpenProject(project);
          else state.openProjectInStudio(project, { markUnsaved: true });
          return;
        } catch (error) {
          if (!(error instanceof ProjectRecoveryRequired) || !current()) throw error;
        }
      }

      // Only photos and oversized legacy collections need a selection screen.
      const meta = archive ? await peekMockupArchive(archive) : null;
      const files = archive ? [archive] : incoming.filter(isImageFile);
      if (!files.length) throw new Error(`Choose photos or a ${MOCKUP_FILE_EXTENSION} project.`);
      if (!meta) checkProjectSize(files.length);
      urls = meta ? [meta.thumbnailUrl] : files.map(f => URL.createObjectURL(f));
      if (!current()) return;
      await Promise.all(urls.map(async url => {
        const image = new Image();
        image.src = url;
        await image.decode();
      }));
      if (!current()) return;
      useAiConsent.getState().decide?.(false);
      state.setApiModalOpen(false);
      state.setPendingLoad({
        file: files[0], files, previewUrls: urls,
        kind: meta ? 'mockup' : 'image', geometryMode: meta?.geometryMode,
        title: files[0].name, imageCount: meta?.imageCount,
      });
      urls = []; // The store owns the accepted URLs until the next selection.
      if (state.stage !== 'load') state.setStage('load');
    } catch (error) {
      if (current()) state.setErrorMessage(error instanceof Error ? error.message : 'Could not open files.');
    } finally {
      urls.forEach(url => URL.revokeObjectURL(url));
      if (id === latest.current) setReading(false);
    }
  }, []);

  useEffect(() => {
    const dragOver = (event: DragEvent) => {
      if (!event.dataTransfer?.types.includes('Files')) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    };
    const drop = (event: DragEvent) => {
      const files = Array.from(event.dataTransfer?.files ?? []);
      if (!files.length) return;
      event.preventDefault();
      const { stage } = useAppStore.getState();
      // Other views own their image/video drops. Projects always take priority.
      if (stage !== 'initial_load' && stage !== 'home' && stage !== 'load' &&
          !files.some(isMockupArchiveFile)) return;
      event.stopPropagation();
      void handleFiles(files);
    };
    window.addEventListener('dragover', dragOver, true);
    window.addEventListener('drop', drop, true);
    return () => {
      window.removeEventListener('dragover', dragOver, true);
      window.removeEventListener('drop', drop, true);
    };
  }, [handleFiles]);

  return { handleFiles, reading, openExample, openingExample };
}
