import { Wordmark } from './Wordmark';
import { designTokens } from '../design/tokens';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AnimatePresence, MotionConfig, motion } from 'motion/react';
import { connectBrowserHistory } from '../store/browserHistory';
import { beginLoad, useAppStore } from '../store/useAppStore';
import { notify } from '../store/useNotificationStore';
import {
  artworkFiles,
  decodeArtworkImage,
  isImageFile,
  isVideoFile,
  loadVideoMetadata,
} from '../engine/imageUtils';
import { createFittedCanvasElement } from '../engine/gpu/SurfaceCompositor';
import { ExampleStack } from './views/ExampleStack';
import { HomeView } from './views/HomeView';
import { CreateView } from './views/CreateView';
import { LoadView } from './views/LoadView';
import { ProgressLabel, ProgressView } from './views/ProgressView';
import { useBatchPause } from './views/imageProcessing';
import { BatchPause } from './views/BatchPause';
import { LeftArtworkCanvas, preload3D } from './studio/LeftArtworkCanvas';
import { deferredView, LoadingView } from './ui/DeferredView';
import { CanvasInfoModal } from './studio/CanvasInfoModal';
import { API_SHEET_HEIGHT, ApiKeySheet } from './modals/ApiKeySheet';
import {
  getLastCachedSessionKind,
  loadCachedProject,
  loadCachedSelectionSession,
  type CachedSessionKind,
} from '../engine/storage';
import { releaseSceneUrls, restoreProjectUrls } from '../engine/project';
import { importMockupProject, isMockupArchiveFile } from '../engine/mockupArchive';
import { buildSceneMiniPalette } from '../engine/paletteUtils';
import { useIsMobile } from '../hooks/useIsMobile';
import { useLoadFiles } from '../hooks/useLoadFiles';
import { Icon } from './Icons';
import {
  DRAWER_CURVE,
  MATCH_CUT_IN,
  MATCH_CUT_SPLIT,
  SNAP_LAYOUT,
  SNAP_WORDMARK,
  useMatchCut,
} from './motionConfig';
import type { ArtworkMedia, MockupScene } from '../types/mockup';

function artworkIds(scenes: MockupScene[]) {
  const ids = new Set<string>();
  for (const scene of scenes) for (const surface of scene.surfaces) {
    for (const element of surface.elements) ids.add(element.id);
  }
  return ids;
}

function releaseVideo(video: HTMLVideoElement) {
  video.pause();
  video.removeAttribute('src');
  video.load();
  video.remove();
}

const STUDIO_RAIL = 41.1;

const StudioBoard = deferredView(() => import('./studio/StudioBoard').then(m => m.StudioBoard), 'Loading preview');
const SelectVariationView = deferredView(() => import('./views/SelectVariationView').then(m => m.SelectVariationView), 'Loading variations');

export const AppShell: React.FC = () => {
  const isMobile = useIsMobile();
  const cut = useMatchCut();
  const fileLoader = useLoadFiles();
  const createDraft = useRef('');

  // Granular Zustand selectors so AppShell NEVER re-renders during 120fps drag/resize/sliders/crop!
  const stage = useAppStore((s) => s.stage);
  const setStage = useAppStore((s) => s.setStage);
  const goBack = useAppStore((s) => s.goBack);
  const apiKey = useAppStore((s) => s.apiKey);
  const apiModalOpen = useAppStore((s) => s.apiModalOpen);
  const setApiModalOpen = useAppStore((s) => s.setApiModalOpen);
  const infoModalOpen = useAppStore((s) => s.infoModalOpen);
  const setInfoModalOpen = useAppStore((s) => s.setInfoModalOpen);
  const progress = useAppStore((s) => s.progress);
  const batchPaused = useBatchPause(s => !!s.issue);
  const sceneId = useAppStore((s) => s.scene?.id ?? null);
  const scenePalette = useAppStore((s) => s.scene?.palette ?? null);
  const hasUnsavedChanges = useAppStore((s) => s.hasUnsavedChanges);
  const variationsCount = useAppStore((s) => s.variations.length);
  const addCanvasElement = useAppStore((s) => s.addCanvasElement);
  const openProjectInStudio = useAppStore((s) => s.openProjectInStudio);
  const restoreSelectionSession = useAppStore((s) => s.restoreSelectionSession);
  const hasScene = sceneId !== null;
  const showingProgress = stage === 'generating_previews' || stage === 'processing_final';
  const projectKey = useAppStore((s) => s.projectRevision);
  const pending3D = useAppStore(s => s.pendingLoad?.geometryMode === 'multi_face_3d');
  const studioPalette = scenePalette ? buildSceneMiniPalette(scenePalette) : null;

  useEffect(() => {
    if (fileLoader.reading || fileLoader.openingExample || stage === 'load' || stage === 'processing_final') void StudioBoard.preload();
    if (stage === 'generating_previews') void SelectVariationView.preload();
    if (stage === 'load' && pending3D) void preload3D();
  }, [stage, pending3D, fileLoader.reading, fileLoader.openingExample]);

  const [cachedSessionKind, setCachedSessionKind] = useState<CachedSessionKind | null>(null);
  const hasCachedSession = cachedSessionKind !== null;
  const [restoringSession, setRestoringSession] = useState(false);
  const [mobileTrayExpanded, setMobileTrayExpanded] = useState(false);

  useEffect(() => {
    if (stage !== 'home' && !useAppStore.getState().stagePath.includes('create')) createDraft.current = '';
    if (stage !== 'studio') setMobileTrayExpanded(false);
    if (stage !== 'home') return;
    let active = true;
    void getLastCachedSessionKind().then(kind => {
      if (active) setCachedSessionKind(kind);
    });
    return () => { active = false; };
  }, [stage]);

  const handleRestoreSession = useCallback(async () => {
    if (restoringSession) return;
    const current = beginLoad();
    setRestoringSession(true);
    try {
      const kind = cachedSessionKind ?? (await getLastCachedSessionKind());
      if (kind === 'select_variation') {
        void SelectVariationView.preload();
        const sel = await loadCachedSelectionSession();
        if (!current()) return;
        if (sel && sel.tiles.length > 0) {
          restoreSelectionSession(sel);
          return;
        }
      }
      void StudioBoard.preload();
      const cached = await loadCachedProject();
      if (!current()) return;
      if (!cached) throw new Error('Saved session unavailable.');
      const project = cached instanceof Blob ? await importMockupProject(cached) : restoreProjectUrls(cached);
      if (!current()) {
        for (const scene of project.scenes) releaseSceneUrls(scene, []);
        return;
      }
      openProjectInStudio(project);
    } catch (error) {
      if (current()) useAppStore.getState().setErrorMessage(error instanceof Error ? error.message : 'Could not restore session.');
    } finally {
      setRestoringSession(false);
    }
  }, [restoringSession, cachedSessionKind, openProjectInStudio, restoreSelectionSession]);

  // Shared GPU media registry keyed by CanvasElement ID
  const mediaByElementIdRef = useRef<Map<string, TexImageSource>>(new Map());
  const previewBitmapsByElementIdRef = useRef<Map<string, ImageBitmap>>(new Map());
  const staticBitmapsByElementIdRef = useRef<Map<string, ImageBitmap>>(new Map());
  const videoByElementIdRef = useRef<Map<string, HTMLVideoElement>>(new Map());
  const projectSignal = useRef<AbortSignal | undefined>(undefined);
  const videoPoolRef = useRef<HTMLDivElement>(null);
  const [mediaVersion, setMediaVersion] = useState(0);
  const [preparedProject, setPreparedProject] = useState(0);
  const mediaReady = preparedProject === projectKey;

  // 1. Native browser tab/window close & reload protection when unsaved Studio work or active generation exists
  const shouldProtectWindowClose =
    (stage === 'studio' && hasScene && hasUnsavedChanges) ||
    (stage === 'select_variation' && variationsCount > 0) ||
    showingProgress;

  useEffect(() => {
    if (!shouldProtectWindowClose) return;
    let promptTimer: number | null = null;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
      // If the user chooses "Stay / Cancel" in the browser's close alert, surface our
      // 1-click `.mckp` / `.PSD` save modal immediately so they can save before closing.
      const st = useAppStore.getState();
      if (st.stage === 'studio' && st.scene && st.hasUnsavedChanges) {
        if (promptTimer !== null) window.clearTimeout(promptTimer);
        promptTimer = window.setTimeout(() => {
          useAppStore.getState().requestUnsavedWindowClosePrompt();
        }, 150);
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      if (promptTimer !== null) window.clearTimeout(promptTimer);
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, [shouldProtectWindowClose]);

  // 1b. Cmd+S / Ctrl+S in Studio opens the Save (.mckp / .PSD) popover instead of saving raw HTML
  useEffect(() => {
    if (stage !== 'studio' || !hasScene) return;
    const onSaveKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        const st = useAppStore.getState();
        if (st.unsavedExitTarget) return;
        st.setExportTab('mockup');
        st.setExportOpen(true);
      }
    };
    window.addEventListener('keydown', onSaveKey);
    return () => window.removeEventListener('keydown', onSaveKey);
  }, [stage, hasScene]);

  useEffect(connectBrowserHistory, []);

  // Deliberate still splash intro: hold "Mockup Vision" completely motionless until the
  // display font is painted + a clean 900ms beat, then trigger the choreographed morph into Home.
  useEffect(() => {
    if (stage !== 'initial_load') return;
    let cancelled = false;
    let holdTimer: number | null = null;
    let raf1 = 0;
    let raf2 = 0;

    const startStillBeat = () => {
      if (cancelled) return;
      holdTimer = window.setTimeout(() => {
        if (!cancelled) setStage('home');
      }, 900);
    };

    const fontsReady =
      typeof document !== 'undefined' && document.fonts?.ready
        ? Promise.race([
            document.fonts.ready,
            new Promise<void>((resolve) => window.setTimeout(resolve, 450)),
          ])
        : Promise.resolve();

    void fontsReady.then(() => {
      if (cancelled) return;
      raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(startStillBeat);
      });
    });

    return () => {
      cancelled = true;
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      if (holdTimer !== null) window.clearTimeout(holdTimer);
    };
  }, [stage, setStage]);

  // An undoable deletion retains its media but must stop decoding video. Reclaim
  // bitmaps and DOM nodes when the last reference leaves both history stacks.
  useEffect(() => useAppStore.subscribe((state, previous) => {
    if (state.projectRevision !== previous.projectRevision ||
        (state.historyPast === previous.historyPast && state.historyFuture === previous.historyFuture && state.stage === previous.stage)) return;
    const videos = videoByElementIdRef.current;
    const media = mediaByElementIdRef.current;
    if (!media.size) return;
    const ids = artworkIds(state.scenes);
    for (const [id, video] of videos) {
      if (state.stage !== 'studio' || !ids.has(id)) video.pause();
      else if (video.paused) void video.play().catch(() => {});
    }
    if (media.size === ids.size && [...media.keys()].every(id => ids.has(id))) return;
    const retained = new Set([...state.historyPast, ...state.historyFuture].flatMap(entry => entry.scenes));
    for (const id of artworkIds([...retained])) ids.add(id);
    for (const id of media.keys()) {
      if (ids.has(id)) continue;
      const video = videos.get(id);
      if (video) { releaseVideo(video); videos.delete(id); }
      for (const map of [previewBitmapsByElementIdRef.current, staticBitmapsByElementIdRef.current]) {
        map.get(id)?.close();
        map.delete(id);
      }
      media.delete(id);
    }
  }), []);

  // Resume only artwork still in the active document.
  useEffect(() => {
    const resumeVideos = () => {
      const { stage, scenes } = useAppStore.getState();
      if (stage !== 'studio' || !videoByElementIdRef.current.size) return;
      const ids = artworkIds(scenes);
      videoByElementIdRef.current.forEach((v, id) => {
        if (ids.has(id) && v.paused && v.readyState >= 1) {
          v.muted = true;
          void v.play().catch(() => {});
        }
      });
    };
    window.addEventListener('pointerdown', resumeVideos, { passive: true });
    window.addEventListener('keydown', resumeVideos, { passive: true });
    return () => {
      window.removeEventListener('pointerdown', resumeVideos);
      window.removeEventListener('keydown', resumeVideos);
    };
  }, []);

  const mountLiveVideoElement = useCallback(async (elementId: string, objectUrl: string, signal?: AbortSignal) => {
    const vid = document.createElement('video');
    vid.muted = true;
    vid.defaultMuted = true;
    vid.setAttribute('muted', '');
    vid.playsInline = true;
    vid.setAttribute('playsinline', '');
    vid.setAttribute('webkit-playsinline', '');
    vid.loop = true;
    vid.autoplay = true;
    vid.preload = 'auto';
    vid.style.width = '2px';
    vid.style.height = '2px';
    vid.style.display = 'block';

    videoPoolRef.current?.appendChild(vid);

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        window.clearTimeout(timer);
        vid.removeEventListener('loadeddata', finish);
        vid.removeEventListener('canplay', finish);
        vid.removeEventListener('error', finish);
        signal?.removeEventListener('abort', finish);
        resolve();
      };
      const timer = window.setTimeout(finish, 4000);
      vid.addEventListener('loadeddata', finish, { once: true });
      vid.addEventListener('canplay', finish, { once: true });
      vid.addEventListener('error', finish, { once: true });
      signal?.addEventListener('abort', finish, { once: true });

      vid.src = objectUrl;
      vid.load();
      if (vid.readyState >= 2) finish();
    });

    if (signal?.aborted || vid.error) {
      vid.pause();
      vid.removeAttribute('src');
      vid.load();
      vid.remove();
      if (!signal?.aborted) throw new Error('Could not load this video.');
      return;
    }
    videoByElementIdRef.current.set(elementId, vid);
    mediaByElementIdRef.current.set(elementId, vid);

    const onPlaying = () => setMediaVersion((v) => v + 1);
    vid.addEventListener('playing', onPlaying, { once: true });
    vid.addEventListener('loadeddata', onPlaying, { once: true });

    // A background tab can defer play() indefinitely even with a decoded frame.
    void vid.play().catch(() => {});
  }, []);

  const registerElementMedia = useCallback(
    async (elementId: string, media: ArtworkMedia, signal: AbortSignal) => {
      if (mediaByElementIdRef.current.has(elementId)) return;
      if (media.kind === 'video') {
        await mountLiveVideoElement(elementId, media.objectUrl, signal);
      } else {
        const decoded = await decodeArtworkImage(media.blob, { createPreviewUrl: false });
        if (signal.aborted) {
          decoded.previewBitmap.close();
          decoded.fullBitmap.close();
          return;
        }
        staticBitmapsByElementIdRef.current.set(elementId, decoded.fullBitmap);
        previewBitmapsByElementIdRef.current.set(elementId, decoded.previewBitmap);
        mediaByElementIdRef.current.set(elementId, decoded.previewBitmap);
      }
    },
    [mountLiveVideoElement]
  );

  useEffect(() => {
    videoByElementIdRef.current.forEach(releaseVideo);
    videoByElementIdRef.current.clear();
    previewBitmapsByElementIdRef.current.forEach((b) => b.close());
    previewBitmapsByElementIdRef.current.clear();
    staticBitmapsByElementIdRef.current.forEach((b) => b.close());
    staticBitmapsByElementIdRef.current.clear();
    mediaByElementIdRef.current.clear();

    const curScene = useAppStore.getState().scene;
    if (!curScene) {
      setMediaVersion((v) => v + 1);
      return;
    }

    const controller = new AbortController();
    const { signal } = controller;
    projectSignal.current = signal;
    if (curScene.geometryMode === 'multi_face_3d') void preload3D();
    void (async () => {
      for (const image of useAppStore.getState().scenes) for (const surf of image.surfaces) {
        for (const el of surf.elements) {
          if (signal.aborted) return;
          try {
            await registerElementMedia(el.id, el.media, signal);
          } catch {
            if (!signal.aborted) notify(`Could not load artwork: ${el.media.name}`, 'error');
          }
        }
      }
      if (!signal.aborted) {
        setMediaVersion((v) => v + 1);
        setPreparedProject(projectKey);
      }
    })();

    return () => controller.abort();
  }, [projectKey, registerElementMedia]);

  // Splitting a continuous spread may create a second crop of the same
  // source under a new element ID. Register the new media just like an import.
  useEffect(()=>useAppStore.subscribe((state,prev)=>{
    const next=state.scene, before=prev.scene, signal=projectSignal.current;
    if(!signal || signal.aborted || !next || !before || next.id!==before.id ||
      state.projectRevision!==prev.projectRevision || next.surfaces.length<=before.surfaces.length) return;
    for(const surface of next.surfaces) for(const el of surface.elements) {
      if(mediaByElementIdRef.current.has(el.id)) continue;
      void registerElementMedia(el.id,el.media,signal).then(()=>{
        if(!signal.aborted) setMediaVersion(v=>v+1);
      }).catch(()=>{if(!signal.aborted) notify('Could not load the page artwork.', 'error');});
    }
  }),[registerElementMedia]);

  const handleAddFile = useCallback(
    async (surfaceId: number, file: File) => {
      const signal = projectSignal.current;
      const surf = useAppStore.getState().scene?.surfaces.find(s => s.id === surfaceId);
      if (!surf || !signal || signal.aborted) return;
      let objectUrl: string | undefined;
      try {
        if (isVideoFile(file)) {
          const meta = await loadVideoMetadata(file);
          if (signal.aborted) return;
          objectUrl = URL.createObjectURL(file);
          const media: ArtworkMedia = {
            kind: 'video',
            name: 'Video',
            objectUrl,
            width: meta.width,
            height: meta.height,
            duration: meta.duration,
            mimeType: file.type || 'video/mp4',
            blob: file.slice(0, file.size, file.type),
          };
          const element = createFittedCanvasElement(media, surf.aspectRatio || 1);
          await mountLiveVideoElement(element.id, objectUrl, signal);
          if (signal.aborted) return;
          addCanvasElement(surfaceId, element);
          setMediaVersion((v) => v + 1);
        } else {
          // File.slice() still points at the user's file. Own the bytes so a later
          // overwrite or removal cannot break the preview, autosave or export.
          const type = /\.svg$/i.test(file.name) ? 'image/svg+xml' : file.type;
          const blob = new Blob([await file.arrayBuffer()], { type });
          if (signal.aborted) return;
          const decoded = await decodeArtworkImage(blob);
          if (signal.aborted) {
            decoded.previewBitmap.close();
            decoded.fullBitmap.close();
            if (decoded.previewUrl) URL.revokeObjectURL(decoded.previewUrl);
            return;
          }
          objectUrl = URL.createObjectURL(blob);
          const media: ArtworkMedia = {
            kind: 'image',
            name: 'Artwork',
            objectUrl,
            previewUrl: decoded.previewUrl,
            width: decoded.width,
            height: decoded.height,
            mimeType: blob.type || 'image/png',
            blob,
          };
          const element = createFittedCanvasElement(media, surf.aspectRatio || 1);
          staticBitmapsByElementIdRef.current.set(element.id, decoded.fullBitmap);
          previewBitmapsByElementIdRef.current.set(element.id, decoded.previewBitmap);
          mediaByElementIdRef.current.set(element.id, decoded.previewBitmap);
          addCanvasElement(surfaceId, element);
          setMediaVersion((v) => v + 1);
        }
      } catch (err) {
        if (!signal.aborted) {
          if (objectUrl) URL.revokeObjectURL(objectUrl);
          notify(err instanceof Error ? err.message : 'Could not load artwork.', 'error');
        }
      } finally {
        if (signal.aborted && objectUrl) URL.revokeObjectURL(objectUrl);
      }
    },
    [mountLiveVideoElement, addCanvasElement]
  );

  useEffect(() => {
    if (stage !== 'studio' || !hasScene) return;
    const paste = (event: ClipboardEvent) => {
      const state = useAppStore.getState();
      if (event.defaultPrevented || !event.clipboardData || state.exportOpen || state.infoModalOpen ||
          state.apiModalOpen || state.unsavedExitTarget || state.stage !== 'studio') return;
      const target = event.target;
      if (target instanceof HTMLElement && (target.isContentEditable ||
          target.closest('input, textarea, select, [role="textbox"], [role="dialog"], [role="alertdialog"]'))) return;
      const surfaces = state.scene?.surfaces;
      const surface = surfaces?.find(s => s.id === state.activeSurfaceId) ?? surfaces?.[0];
      if (!surface) return;
      const images = artworkFiles(event.clipboardData).filter(file => isImageFile(file) && !isMockupArchiveFile(file));
      if (!images.length) return;
      event.preventDefault();
      for (const image of images) void handleAddFile(surface.id, image);
    };
    window.addEventListener('paste', paste);
    return () => window.removeEventListener('paste', paste);
  }, [stage, hasScene, handleAddFile]);

  // Desktop split-pane width % (exact 1417px proportions)
  const leftWidthPct = (() => {
    switch (stage) {
      case 'initial_load':
        return '100%';
      case 'home':
        return '56.5%';
      case 'create':
      case 'load':
      case 'select_variation':
        return '29%';
      case 'generating_previews':
      case 'processing_final': {
        const p = Math.max(0, Math.min(100, progress.percent));
        // Leave the white workspace visible as the divider moves into its Studio position.
        const end = stage === 'processing_final' ? STUDIO_RAIL : 100;
        const pct = 30 + (p / 100) * (end - 30);
        return `${pct.toFixed(1)}%`;
      }
      case 'studio':
        return `${STUDIO_RAIL}%`;
    }
  })();

  // Mobile vertical panel height
  const mobileAsideHeight = (() => {
    switch (stage) {
      case 'initial_load':
        return '100%';
      case 'home':
        return '36%';
      case 'studio':
        return mobileTrayExpanded ? '58%' : '37%';
      default:
        return 'calc(76px + env(safe-area-inset-top, 0px))';
    }
  })();

  const leftBgColor = stage === 'studio' && studioPalette ? studioPalette.leftBg : '#232222';
  const rightBgColor = stage === 'studio' && studioPalette
    ? studioPalette.rightBg
    : stage === 'select_variation' ? designTokens.color.accent : designTokens.color.paper;

  // Sync iOS/Android browser chrome status bar color dynamically with the top panel's color!
  useEffect(() => {
    const topColor =
      isMobile && stage === 'studio' && studioPalette ? studioPalette.rightBg : leftBgColor;
    let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (!meta) {
      meta = document.createElement('meta');
      meta.name = 'theme-color';
      document.head.appendChild(meta);
    }
    meta.content = topColor;
  }, [isMobile, stage, leftBgColor, studioPalette]);

  const wordmarkColor =
    stage === 'initial_load' || stage === 'home'
      ? '#ffffff'
      : stage === 'studio' && studioPalette
        ? studioPalette.wordmark
        : stage === 'select_variation'
          ? '#4b4b4b'
          : '#636262';

  const wordmarkScale =
    stage === 'initial_load' ? 1 : stage === 'home' ? 0.525 : 0.145;

  const railTitle = (() => {
    if (stage === 'create') return 'Create';
    if (stage === 'load') return 'Load\nmockup';
    if (stage === 'select_variation') return 'Select\nimages';
    if (showingProgress) return progress.label;
    return null;
  })();
  const railContent = showingProgress
    ? <ProgressLabel key={progress.label + progress.subject} label={progress.label} subject={progress.subject} complete={progress.percent >= 100} paused={batchPaused} />
    : isMobile ? railTitle?.replace(/\s+/g, ' ') : railTitle?.replaceAll(' ', '\n');

  const isMobileStudio = isMobile && stage === 'studio' && hasScene;
  const studioWidth = isMobile ? undefined : `calc(100vw - ${STUDIO_RAIL}vw)`;
  const controlsY = apiModalOpen && !isMobile ? `calc(-1 * ${API_SHEET_HEIGHT})` : '0px';
  // Finish widening the workspace at the Home cut so the prompt keeps its line breaks.
  const splitCut = !isMobile && (stage === 'create' || stage === 'load');
  const panelTransition = cut.reduced ? { duration: 0 } : splitCut ? MATCH_CUT_SPLIT : SNAP_LAYOUT;

  return (
    <MotionConfig reducedMotion="user">
      <div
        data-mobile-studio={isMobileStudio ? (mobileTrayExpanded ? 'expanded' : 'compact') : undefined}
        style={{ backgroundColor: isMobileStudio ? rightBgColor : '#232222' }}
        className={`relative w-full h-[100dvh] overflow-hidden flex ${
          isMobile ? 'flex-col' : 'flex-row'
        }`}
      >
        {/* Unoccluded in-viewport video pool so Chromium/WebKit NEVER freeze off-DOM video decoding */}
        <div
          ref={videoPoolRef}
          aria-hidden
          className="fixed bottom-0 right-0 w-[4px] h-[4px] opacity-[0.01] pointer-events-none overflow-hidden z-50"
        />

        {/* PERSISTENT MORPHING PRIMARY PANEL (Desktop: Left Rail/Studio Canvas | Mobile: Top Header/Home Hero, or Bottom Artwork Tray in Studio!) */}
        <motion.aside
          initial={false}
          animate={
            isMobile
              ? {
                  width: '100%',
                  height: mobileAsideHeight,
                  backgroundColor: leftBgColor,
                }
              : {
                  width: leftWidthPct,
                  height: '100%',
                  backgroundColor: leftBgColor,
                }
          }
          transition={panelTransition}
          onClick={() => {
            if (stage === 'initial_load') setStage('home');
          }}
          className={`relative shrink-0 overflow-hidden z-20 ${stage === 'home' ? 'home-rail' : ''} ${
            isMobileStudio ? 'studio-tray order-2 rounded-t-[24px] shadow-[0_-10px_36px_rgba(0,0,0,0.28)]' : 'order-1'
          }`}
        >
          {/* DESKTOP PERSISTENT WORDMARK — starts 100% still on splash, then morphs smoothly into Home / Studio */}
          {!isMobile && (
            <motion.div
              initial={false}
              animate={{
                x: stage === 'initial_load' || stage === 'home' ? designTokens.layout.brand.left : designTokens.layout.wordmark.left,
                y: apiModalOpen
                  ? 14
                  : stage === 'initial_load' || stage === 'home'
                    ? designTokens.layout.brand.top
                    : designTokens.layout.wordmark.top,
                scale: wordmarkScale,
                color: wordmarkColor,
              }}
              transition={apiModalOpen ? DRAWER_CURVE : splitCut ? panelTransition : SNAP_WORDMARK}
              style={{ transformOrigin: 'top left' }}
              onClick={(e) => {
                if (stage === 'initial_load') {
                  e.stopPropagation();
                  setStage('home');
                  return;
                }
                if (stage !== 'home') setStage('home');
              }}
              className={`absolute top-0 left-0 z-30 select-none ${
                stage !== 'initial_load' && stage !== 'home' ? 'cursor-pointer' : ''
              }`}
            >
              <h1 aria-label="Mockup Vision" className="font-display font-normal ui-type-brand">
                <Wordmark />
              </h1>
            </motion.div>
          )}

          {/* MOBILE HEADER / SPLASH WORDMARK — starts 100% still on splash, then scales smoothly into Home header */}
          {isMobile && !isMobileStudio && (
            <>
              {stage === 'initial_load' || stage === 'home' ? (
                <div className="mobile-brand px-[var(--ui-layout-mobile-gutter)] select-none">
                  <motion.div
                    initial={false}
                    animate={{
                      y: stage === 'initial_load' ? 28 : 0,
                      scale: stage === 'initial_load' ? 1 : 0.62,
                      color: wordmarkColor,
                    }}
                    transition={SNAP_WORDMARK}
                    style={{ transformOrigin: 'top left' }}
                  >
                    <h1 aria-label="Mockup Vision" className="font-display font-normal ui-type-brand-mobile">
                      <Wordmark />
                    </h1>
                  </motion.div>
                </div>
              ) : (
                <div
                  style={{ paddingTop: 'env(safe-area-inset-top, 0px)' }}
                  className="w-full h-full px-[var(--ui-layout-mobile-gutter)] flex items-center justify-between gap-[var(--ui-space-3)] "
                >
                  <div className="flex items-center gap-[var(--ui-space-3)] shrink-0">
                    <button
                      onClick={goBack}
                      aria-label="Back"
                      className="btn-tactile w-[var(--ui-control-icon)] h-[var(--ui-control-icon)] rounded-full bg-white/12 text-white flex items-center justify-center shrink-0 cursor-pointer"
                    >
                      <Icon name="back" />
                    </button>
                    <button
                      aria-label="Mockup Vision"
                      onClick={() => setStage('home')}
                      style={{ color: wordmarkColor }}
                      className="font-display ui-type-choice leading-[0.92] tracking-[-0.02em] text-left cursor-pointer"
                    >
                      <Wordmark />
                    </button>
                  </div>

                  {railTitle && (
                    <p className="font-display ui-type-choice leading-[1.02] tracking-[-0.02em] text-white text-right min-w-0 flex-1 text-balance">
                      {railContent}
                    </p>
                  )}
                </div>
              )}
            </>
          )}

          {/* MOBILE STUDIO TRAY HANDLE — tap to expand/collapse Artwork Canvas height seamlessly */}
          {isMobileStudio && studioPalette && (
            <button
              type="button"
              onClick={() => setMobileTrayExpanded((e) => !e)}
              aria-label={mobileTrayExpanded ? 'Collapse artwork canvas' : 'Expand artwork canvas'}
              className="absolute top-0 left-1/2 -translate-x-1/2 z-30 w-[108px] h-[var(--ui-selection-hit)] flex items-center justify-center cursor-pointer"
            >
              <span
                style={{ backgroundColor: studioPalette.wordmark }}
                className="w-10 h-[4px] rounded-full opacity-70"
              />
            </button>
          )}

          {/* DESKTOP MID-LEFT RAIL STATUS LABEL — pushed smoothly upward when ApiKeySheet rises */}
          {!isMobile && (
            <motion.div
              animate={{ y: apiModalOpen ? -120 : 0 }}
              transition={DRAWER_CURVE}
              className="absolute left-[32px] right-[28px] top-[46%] -translate-y-1/2 py-1.5 select-none pointer-events-none"
            >
              {railTitle && (
                <motion.p
                  key={railTitle}
                  {...cut.label}
                  className="font-display font-normal ui-type-wordmark text-white whitespace-pre-line break-words"
                >
                  {railContent}
                </motion.p>
              )}
            </motion.div>
          )}

          {/* Studio Artwork Canvas — Desktop Left Panel OR Mobile Bottom Tray */}
          {stage === 'studio' && hasScene && (
            <motion.div
              initial={cut.label.initial}
              animate={{ y: !isMobile && apiModalOpen ? -120 : 0 }}
              transition={apiModalOpen ? DRAWER_CURVE : MATCH_CUT_IN}
              className="relative flex justify-center w-full h-full"
            >
              {mediaReady ? (
                <LeftArtworkCanvas
                  workspaceWidth={isMobile ? undefined : `${STUDIO_RAIL}vw`}
                  mediaByElementId={mediaByElementIdRef.current}
                  mediaVersion={mediaVersion}
                  onAddFile={(id, f) => void handleAddFile(id, f)}
                />
              ) : <LoadingView label="Loading artwork" />}
            </motion.div>
          )}

          {/* Only morph the key/back button between pages. The row follows the sheet in both directions. */}
          {stage !== 'initial_load' && (!isMobile || stage === 'home') && (
            <motion.div
              initial={cut.reduced ? false : { y: 20, scale: 0.94 }}
              animate={cut.reduced ? undefined : { y: controlsY, scale: 1 }}
              style={cut.reduced ? { y: controlsY } : undefined}
              transition={{ y: DRAWER_CURVE, scale: SNAP_LAYOUT }}
              className={`absolute bottom-[var(--ui-layout-controls-inset)] left-[var(--ui-layout-wordmark-left)] z-[45] flex items-center ${stage === 'home' ? 'home-tools' : stage === 'studio' ? 'studio-nav gap-[var(--ui-space-1)]' : 'gap-[var(--ui-space-3)]'}`}
            >
              {stage === 'home' ? (
                <>
                  <motion.button
                    layoutId={isMobile ? undefined : "bottom-left-pill"}
                    layoutDependency={stage}
                    onClick={() => setApiModalOpen(!apiModalOpen)}
                    aria-label="Google AI Studio API Key"
                    title={apiKey ? 'Manage saved API key' : 'Set up Google AI Studio key'}
                    aria-expanded={apiModalOpen}
                    className="btn-tactile home-tool"
                  >
                    <Icon name="key" size={isMobile ? 'regular' : 'trigger'} />
                    <span
                      className={`absolute top-1 right-1 w-2.5 h-2.5 rounded-full border-2 border-[#232222] ${
                        apiKey ? 'bg-white/80' : 'bg-amber-400'
                      }`}
                    />
                  </motion.button>

                  {hasCachedSession && (
                    <motion.button
                      initial={{ scale: 0.92 }}
                      animate={{ scale: 1, transition: MATCH_CUT_IN }}
                      disabled={restoringSession || !!fileLoader.openingExample}
                      onClick={() => void handleRestoreSession()}
                      title={
                        cachedSessionKind === 'select_variation'
                          ? 'Restore last selection'
                          : 'Restore last Studio session'
                      }
                      className="btn-tactile home-tool"
                    >
                      {restoringSession ? <LoadingView label="Restoring session"><Icon name="history" size={isMobile ? 'regular' : 'trigger'} /></LoadingView> : <Icon name="history" size={isMobile ? 'regular' : 'trigger'} />}
                    </motion.button>
                  )}
                  <ExampleStack
                    disabled={fileLoader.reading || restoringSession || apiModalOpen}
                    opening={fileLoader.openingExample}
                    onOpen={fileLoader.openExample}
                  />
                </>
              ) : (
                <>
                  <motion.button
                    layoutId="bottom-left-pill"
                    layoutDependency={stage}
                    onClick={goBack}
                    aria-label="Back"
                    title="Back"
                    style={{
                      backgroundColor:
                        stage === 'studio' && studioPalette
                          ? studioPalette.surfaceMid
                          : 'rgba(255,255,255,0.10)',
                      color: stage === 'studio' && studioPalette ? studioPalette.accent : '#ffffff',
                    }}
                    className={stage === 'studio' ? 'btn-tactile ui-tool' : 'btn-tactile w-[var(--ui-control-trigger)] h-[var(--ui-control-trigger)] rounded-full flex items-center justify-center cursor-pointer'}
                  >
                    <Icon name="back" size={stage === 'studio' ? 'regular' : 'trigger'} />
                  </motion.button>

                  {/* Canvas dimensions and sample image */}
                  {stage === 'studio' && studioPalette && (
                    <motion.button
                      initial={{ scale: 0.92 }}
                      animate={{ scale: 1, transition: MATCH_CUT_IN }}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={() => setInfoModalOpen(!infoModalOpen)}
                      aria-label="Canvas Info & Sample Image"
                      aria-expanded={infoModalOpen}
                      title="Canvas size and sample image"
                      style={{
                        backgroundColor: infoModalOpen
                          ? studioPalette.accent
                          : studioPalette.surfaceMid,
                        color: infoModalOpen ? studioPalette.panelDark : studioPalette.accent,
                      }}
                      className="btn-tactile ui-tool"
                    >
                      <Icon name="canvasInfo" />
                    </motion.button>
                  )}
                </>
              )}
            </motion.div>
          )}

          {/* Both studio panels portal out of the rail when shown as mobile trays. */}
          {stage === 'studio' && hasScene && <CanvasInfoModal />}

          <ApiKeySheet />
        </motion.aside>

        {/* PERSISTENT MORPHING MAIN VIEWPORT (Desktop: Right Panel | Mobile: Main Panel below header, or TOP live Mockup Viewport in Studio!) */}
        <main
          className={`relative flex-1 min-w-0 min-h-0 ${stage === 'generating_previews' ? 'overflow-visible' : 'overflow-hidden'} ${
            isMobileStudio ? 'order-1' : 'order-2'
          }`}
          style={{ backgroundColor: stage === 'initial_load' ? '#232222' : rightBgColor }}
        >
          {showingProgress && <ProgressView key={stage} paused={batchPaused} />}
          <AnimatePresence mode="wait" initial={false}>
            {stage === 'home' && <HomeView key="home" {...fileLoader} />}
            {stage === 'create' && <CreateView key="create" draftRef={createDraft} />}
            {stage === 'load' && <LoadView key="load" {...fileLoader} />}
            {stage === 'select_variation' && (
              <SelectVariationView key="select" />
            )}
            {stage === 'studio' && sceneId && (
              <div key="studio" className="absolute inset-y-0 right-0 w-full" style={{ width: studioWidth }}>
                <StudioBoard
                  key={projectKey}
                  mediaReady={mediaReady}
                  mediaByElementId={mediaByElementIdRef.current}
                  staticBitmapsByElementId={staticBitmapsByElementIdRef.current}
                  mediaVersion={mediaVersion}
                  onAddFile={(id, f) => void handleAddFile(id, f)}
                />
              </div>
            )}
          </AnimatePresence>
        </main>

        {stage === 'processing_final' && <BatchPause />}
      </div>
    </MotionConfig>
  );
};
