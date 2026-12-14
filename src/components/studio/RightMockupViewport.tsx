import { inspectionLayers, mapNames } from '../../engine/layers';
import { LayerStrip, MapButton, MapProgress, hasLayerPreview, type MapJob } from './LayerStrip';
import { designTokens } from '../../design/tokens';
import { appliedMaskPixels } from '../../engine/maskOffset';
import { releaseSceneUrls } from '../../engine/project';
import { requestAiConsent } from '../../store/useAiConsent';
import { Wordmark } from '../Wordmark';
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { StudioGallery } from './StudioGallery';
import { fitFrame, useStudioSize } from '../../hooks/useStudioSize';
import { useFileDragState } from '../../hooks/useFileDragState';
import { AnimatePresence, motion } from 'motion/react';
import { useAppStore } from '../../store/useAppStore';
import { MockupGpuRenderer } from '../../engine/gpu/MockupRenderer';
import { renderSurfaceElementsToCanvas } from '../../engine/gpu/SurfaceCompositor';
import { triggerBrowserDownload } from '../../engine/gpu/exporter';
import { hasVideo } from '../../engine/gpu/exportPlan';
import { artworkFiles, createAmbientBackdropUrl, isArtworkDrag, rgbaToBlob } from '../../engine/imageUtils';
import { getSceneControlShades } from '../../engine/paletteUtils';
import { getActiveSceneViewRect } from '../../engine/cutoutUtils';
import { useIsMobile, useTrayLayout } from '../../hooks/useIsMobile';
import { useCutoutTransition } from '../../hooks/useCutoutTransition';
import { useMockupArtwork } from '../../hooks/useMockupArtwork';
import { ProjectedSelection, projectSelection } from './ProjectedSelection';
import { Icon } from '../Icons';
import { SlidersDrawer } from './SlidersDrawer';
import { ExportPopover } from './ExportPopover';
import { PreviewLoupe } from './PreviewLoupe';
import { notify } from '../../store/useNotificationStore';
import { ResponsivePanel } from '../ui/ResponsivePanel';
import { PillButton, IconButton } from '../ui/Controls';
import { OpeningPasses } from './MockupPasses';
import { SelectionDeck, type SelectionOption } from '../SelectionDeck';
import { MATCH_CUT_IN, SNAP_LAYOUT, SNAP_TAP, useMatchCut } from '../motionConfig';
import type { CanvasElement, CropState, MockupSurface, Point2D } from '../../types/mockup';

type MapAction = MapJob['key'];

interface RightMockupViewportProps {
  mediaReady: boolean;
  mediaByElementId: Map<string, TexImageSource>;
  staticBitmapsByElementId: Map<string, ImageBitmap>;
  mediaVersion: number;
  onAddFile: (surfaceId: number, file: File) => void;
}

const CROP_PRESETS: Array<{ id: CropState['aspectLock']; label: string; ratio?: number }> = [
  { id: 'original', label: 'Original' },
  { id: 'free', label: 'Free' },
  { id: '1:1', label: '1:1', ratio: 1 },
  { id: '4:5', label: '4:5', ratio: 4 / 5 },
  { id: '4:3', label: '4:3', ratio: 4 / 3 },
  { id: '3:4', label: '3:4', ratio: 3 / 4 },
  { id: '16:9', label: '16:9', ratio: 16 / 9 },
  { id: '9:16', label: '9:16', ratio: 9 / 16 },
];

export const RightMockupViewport: React.FC<RightMockupViewportProps> = ({
  mediaReady,
  mediaByElementId,
  staticBitmapsByElementId,
  mediaVersion,
  onAddFile,
}) => {
  const isMobile = useIsMobile();
  const cut = useMatchCut();
  const trayLayout = useTrayLayout();
  const {
    scene,
    scenes,
    projectRevision,
    goBack,
    setStage,
    apiKey,
    setApiModalOpen,
    activeSurfaceId,
    setSelectedElementId,
    debugView,
    setDebugView,
    layersViewOpen,
    setLayersViewOpen,
    editPinsMode,
    setEditPinsMode,
    slidersOpen,
    setSlidersOpen,
    exportOpen,
    setExportOpen,
    setExportTab,
    infoModalOpen,
    setInfoModalOpen,
    updateCrop,
    setTransparentBg,
    setSceneObjectCutout,
    updateSurfaceCorners,
  } = useAppStore();

  const [pendingMap, setPendingMap] = useState<MapJob>();
  const [failedMap, setFailedMap] = useState<MapAction>();
  const dismissMapError = useRef<(() => void) | undefined>(undefined);
  const [rejectedMask, setRejectedMask] = useState<{ png: Blob; reason: string }>();
  useEffect(() => {
    setRejectedMask(undefined);
    setFailedMap(undefined);
  }, [scene?.id]);
  const [maskOverlay, setMaskOverlay] = useState(false);
  const renderView = debugView === 1 && !maskOverlay ? 16 : debugView;
  const [layerImage, setLayerImage] = useState<{
    blob: Blob;
    url: string;
    size: string;
    image: HTMLImageElement;
  }>();
  const entries = React.useMemo(() => scene ? inspectionLayers(scene) : [], [scene]);
  const layer = entries[debugView] ?? entries[0];
  const blob = layer?.blob;
  const inspectedBlob = layersViewOpen ? blob : undefined;
  useEffect(() => {
    if (!inspectedBlob) return;
    const url = URL.createObjectURL(inspectedBlob);
    const image = new Image();
    image.onload = () => setLayerImage({
      blob: inspectedBlob, image, url, size: image.naturalWidth + ' × ' + image.naturalHeight,
    });
    image.onerror = () => notify('Map image could not be decoded.', 'error');
    image.src = url;
    return () => {
      image.onload = image.onerror = null;
      URL.revokeObjectURL(url);
      setLayerImage(undefined);
    };
  }, [inspectedBlob]);

  const viewportRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const refreshLoupe = useRef<(() => void) | null>(null);
  const frameBoxRef = useRef<HTMLDivElement>(null);
  const rendererRef = useRef<MockupGpuRenderer | null>(null);
  const surfaceCanvasesRef = useRef<Array<HTMLCanvasElement>>([]);
  const [focusedPin, setFocusedPin] = useState<number | null>(null);
  const [ready, setReady] = useState<{
    id: string; master: Blob; mask: Blob; objectMask?: Blob; failedMask?: Blob; failed?: boolean;
  } | null>(null);
  const currentPreview = !!scene && ready?.id === scene.id && ready.master === scene.layers.masterBlob &&
    ready.mask === scene.layers.maskBlob;
  const photoReady = mediaReady && currentPreview && !ready.failed;
  const gpuReady = photoReady && (!scene.transparentBg || !scene.layers.objectMaskBlob ||
    ready.objectMask === scene.layers.objectMaskBlob);
  const previewFailed = currentPreview && (ready.failed || Boolean(
    scene.transparentBg && ready.failedMask && ready.failedMask === scene.layers.objectMaskBlob
  ));
  const [backdrop, setBackdrop] = useState<{ master: Blob; url: string } | null>(null);
  const backdropUrl = backdrop?.master === scene?.layers.masterBlob ? backdrop?.url : undefined;
  const [cropMenuOpen, setCropMenuOpen] = useState(false);
  const cropWheel = useRef({ time: -Infinity, gesture: Symbol() });
  const stageSize = useStudioSize(viewportRef, isMobile);
  const [extracting, setExtracting] = useState(false);
  const cutoutBusy = extracting || pendingMap?.key === 'cutout';
  const [cutoutError, setCutoutError] = useState<string | null>(null);
  const [dragDepthRef, dropTarget, setDropTarget] = useFileDragState<{
    surface: MockupSurface; placement: number;
  } | null>(null);
  const dragHoverRight = !!dropTarget;
  const [justDroppedRight, setJustDroppedRight] = useState(false);
  const [zoomOn, setZoomOn] = useState(false);
  const loupeActive = zoomOn && gpuReady && !dragHoverRight && !justDroppedRight &&
    !scene?.crop.active && !editPinsMode && !layersViewOpen && !exportOpen;
  const hasAnyVideo = Boolean(scene && hasVideo(scene));

  // Per-surface dirty cache so sliders/crop/pins NEVER re-composite artwork, and video only uploads on new frames!
  const surfCacheRef = useRef<
    Array<{
      elementsRef: CanvasElement[] | null;
      mediaVersion: number;
      videoStamp: string;
      isHighRes: boolean;
    }>
  >([]);
  const lastSurfaceEditAtRef = useRef<number>(0);
  const lastPlayNudgeAtRef = useRef<number>(0);
  const settleTimerRef = useRef<number>(0);

  const sceneRef = useRef(scene);
  sceneRef.current = scene;
  const debugRef = useRef(renderView);
  debugRef.current = renderView;
  const editPinsRef = useRef(editPinsMode);
  editPinsRef.current = editPinsMode;
  const mediaRef = useRef(mediaByElementId);
  mediaRef.current = mediaByElementId;
  const mediaVerRef = useRef(mediaVersion);
  mediaVerRef.current = mediaVersion;

  const getSurfCanvas = (slot: number) => {
    if (!surfaceCanvasesRef.current[slot]) {
      surfaceCanvasesRef.current[slot] = document.createElement('canvas');
    }
    return surfaceCanvasesRef.current[slot];
  };

  // Generate a tiny 128px ambient backdrop once per scene (eliminates 4K/8K CSS blur-[57px] GPU stall!)
  useEffect(() => {
    if (!scene?.layers.masterBlob) {
      setBackdrop(null);
      return;
    }
    let disposed = false;
    let createdUrl: string | null = null;
    void createAmbientBackdropUrl(scene.layers.masterBlob, 128).then((url) => {
      if (disposed) {
        URL.revokeObjectURL(url);
      } else {
        createdUrl = url;
        setBackdrop({ master: scene.layers.masterBlob, url });
      }
    }).catch(() => { /* The scene palette already supplies the background. */ });
    return () => {
      disposed = true;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [scene?.layers.masterBlob]);

  // Reuse the full-size renderer across photos.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !scene) return;

    let disposed = false;
    surfCacheRef.current = [];
    lastSurfaceEditAtRef.current = 0;
    setReady(null);
    const photo = { id: scene.id, master: scene.layers.masterBlob, mask: scene.layers.maskBlob };
    const load = async () => {
      const renderer = rendererRef.current ??= new MockupGpuRenderer(canvas, { preview: true });
      await renderer.loadScene(scene, { maxMasterDim: 2560 });
      if (!disposed) setReady({ ...photo, objectMask: scene.layers.objectMaskBlob });
    };
    void load().catch(() => {
      if (!disposed) {
        setReady({ ...photo, failed: true });
      }
    });

    return () => {
      disposed = true;
      window.clearTimeout(settleTimerRef.current);
    };
  }, [scene?.id, scene?.layers.masterBlob, scene?.layers.maskBlob, scene?.layers.whitePlateBlob, scene?.layers.reflectionBlob]);

  useEffect(() => {
    if (previewFailed) return notify('Live preview unavailable. Edits may not appear on the photo.', 'error');
  }, [previewFailed]);

  // Dispose WebGL context on unmount
  useEffect(() => {
    return () => {
      window.clearTimeout(settleTimerRef.current);
      rendererRef.current?.dispose();
      rendererRef.current = null;
    };
  }, []);

  // Sync on-demand object cutout mask into the active WebGL2 context immediately when extracted
  useEffect(() => {
    const renderer = rendererRef.current;
    const objectMask = scene?.layers.objectMaskBlob;
    if (!photoReady || !renderer || !objectMask || ready.objectMask === objectMask || ready.failedMask === objectMask) return;
    let cancelled = false;
    void renderer
      .uploadObjectMask(objectMask, scene.layers.objectMaskUrl || '')
      .then(() => {
        if (!cancelled) setReady({ ...ready, objectMask, failedMask: undefined });
      }).catch(() => {
        if (!cancelled) setReady({ ...ready, failedMask: objectMask });
      });
    return () => {
      cancelled = true;
    };
  }, [photoReady, ready, scene?.layers.objectMaskUrl, scene?.layers.objectMaskBlob]);

  // Compute exact pixel-locked frame dimensions that NEVER deform aspect ratio on any panel/crop/cutout transition!
  const isTransparent = Boolean(
    scene?.transparentBg && scene.layers.objectMaskBlob && scene.layers.objectBbox
  );
  const activeViewRect: [number, number, number, number] = scene
    ? editPinsMode && !isTransparent
      ? [0, 0, 1, 1]
      : getActiveSceneViewRect(scene)
    : [0, 0, 1, 1];
  const masterAspect = scene ? scene.masterWidth / Math.max(1, scene.masterHeight) : 1;
  const croppedAspect = scene
    ? (scene.masterWidth * activeViewRect[2]) / Math.max(1, scene.masterHeight * activeViewRect[3])
    : 1;

  const stripInset = layersViewOpen && !trayLayout ? designTokens.control.trigger + designTokens.control.icon + designTokens.space[8] : 0;
  const frame = fitFrame({ ...stageSize, h: stageSize.h - stripInset }, isMobile, croppedAspect, isTransparent, scene?.crop.active, scenes.length > 1);
  const { width: frameW, height: frameH } = frame;

  const syncCanvasResolution = useCallback(
    (explicitW?: number, explicitH?: number) => {
      const canvas = canvasRef.current;
      if (!canvas) return false;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cssW = explicitW ?? canvas.clientWidth;
      const cssH = explicitH ?? canvas.clientHeight;
      if (cssW < 2 || cssH < 2) return false;
      const targetW = Math.max(2, Math.round(cssW * dpr));
      const targetH = Math.max(2, Math.round(cssH * dpr));
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
        return true;
      }
      return false;
    },
    []
  );

  const drawMockupFrame = useCallback(
    (opts?: { forceHighRes?: boolean; fromVideoTick?: boolean }) => {
      const curScene = sceneRef.current;
      const renderer = rendererRef.current;
      const canvas = canvasRef.current;
      if (!curScene || !renderer || !canvas) return;

      if (canvas.width < 4 || canvas.height < 4) {
        syncCanvasResolution();
      }

      const now = performance.now();
      const curMediaVer = mediaVerRef.current;
      const isRapidEditing = !opts?.forceHighRes && lastSurfaceEditAtRef.current > 0 && now - lastSurfaceEditAtRef.current < 160;
      let anyUploaded = false;
      let needsHighResSettle = false;

      for (let i = 0; i < curScene.surfaces.length; i++) {
        const surf = curScene.surfaces[i];
        let cache = surfCacheRef.current[i];
        if (!cache) {
          cache = { elementsRef: null, mediaVersion: -1, videoStamp: '', isHighRes: false };
          surfCacheRef.current[i] = cache;
        }

        const elementsChanged =
          cache.elementsRef !== surf.elements || cache.mediaVersion !== curMediaVer;

        // Track live video frame progression on this surface
        let surfHasVideo = false;
        let videoStamp = '';
        for (const el of surf.elements) {
          if (el.media.kind === 'video') {
            surfHasVideo = true;
            const src = mediaRef.current.get(el.id);
            if (src instanceof HTMLVideoElement) {
              if (src.paused && src.readyState >= 1 && now - lastPlayNudgeAtRef.current > 1200) {
                lastPlayNudgeAtRef.current = now;
                src.muted = true;
                void src.play().catch(() => {});
              }
              const frames = src.getVideoPlaybackQuality?.().totalVideoFrames;
              videoStamp += `${el.id}:${src.readyState}:${frames || src.currentTime.toFixed(4)};`;
            } else {
              videoStamp += `${el.id}:pending;`;
            }
          }
        }

        const videoAdvanced = surfHasVideo && videoStamp !== cache.videoStamp;
        const upgradeToHighRes =
          Boolean(opts?.forceHighRes) && !surfHasVideo && !cache.isHighRes && surf.elements.length > 0;

        if (!elementsChanged && !videoAdvanced && !upgradeToHighRes) {
          continue;
        }

        const isTransformEdit =
          elementsChanged &&
          cache.elementsRef !== null &&
          cache.elementsRef.length === surf.elements.length &&
          surf.elements.length > 0;

        if (elementsChanged) {
          lastSurfaceEditAtRef.current = now;
        }

        if (surf.elements.length > 0) {
          const compCanvas = getSurfCanvas(i);
          const fastMode = surfHasVideo || isRapidEditing || isTransformEdit;
          const compDim = surfHasVideo ? 1024 : fastMode ? 640 : 1536;
          const drew = renderSurfaceElementsToCanvas(
            compCanvas,
            surf,
            mediaRef.current,
            compDim,
            fastMode ? 'fast' : 'high'
          );
          if (drew) {
            renderer.uploadSurfaceMedia(i, compCanvas, fastMode);
            anyUploaded = true;
            cache.isHighRes = !fastMode;
            if (fastMode && !surfHasVideo) {
              needsHighResSettle = true;
            }
          } else if (!surfHasVideo) {
            renderer.clearSurfaceMedia(i);
            cache.isHighRes = true;
          }
        } else {
          renderer.clearSurfaceMedia(i);
          cache.isHighRes = true;
          anyUploaded = true;
        }

        cache.elementsRef = surf.elements;
        cache.mediaVersion = curMediaVer;
        cache.videoStamp = videoStamp;
      }

      // If this was a video rAF tick and no video frame actually changed, skip redundant GPU draw!
      if (opts?.fromVideoTick && !anyUploaded) {
        return;
      }

      const useCutout = Boolean(
          curScene.transparentBg &&
          curScene.layers.objectMaskBlob &&
          curScene.layers.objectBbox
      );
      const viewRect: [number, number, number, number] =
        editPinsRef.current && !useCutout
          ? [0, 0, 1, 1]
          : getActiveSceneViewRect(curScene);

      renderer.render(curScene, {
        viewRect,
        // Selected layer is rendered directly in the flat viewport.
        debugView: debugRef.current,
        supersample: false,
        transparentBg: useCutout,
      });
      refreshLoupe.current?.();

      // Schedule ONE crisp mipmapped settle pass 160ms after interactive drag/resize stops!
      if (needsHighResSettle) {
        window.clearTimeout(settleTimerRef.current);
        settleTimerRef.current = window.setTimeout(() => {
          drawMockupFrame({ forceHighRes: true });
        }, 160);
      }
    },
    [syncCanvasResolution]
  );

  const canInteract = !zoomOn && !scene?.crop.active && !editPinsMode && !layersViewOpen && !debugView &&
    !dragHoverRight && !justDroppedRight && !slidersOpen && !infoModalOpen && !exportOpen;
  const interactive = gpuReady && canInteract;
  const artwork = useMockupArtwork(canvasRef, rendererRef, scene, interactive, frameW, frameH, activeViewRect);
  const selection = artwork.selection;
  const browsing = scenes.length > 1 && canInteract && !artwork.editing && !cutoutBusy;

  // Pre-paint synchronous buffer resize + WebGL draw so crop/panel/cutout transitions NEVER stretch for even 1 frame!
  useLayoutEffect(() => {
    if (!gpuReady) return;
    syncCanvasResolution(frameW, frameH);
    drawMockupFrame();
  }, [
    gpuReady,
    frameW,
    frameH,
    mediaVersion,
    scene?.compositing,
    scene?.crop,
    scene?.transparentBg,
    scene?.layers.objectMaskUrl,
    scene?.layers.depthUrl,
    scene?.surfaces,
    renderView,
    layersViewOpen,
    editPinsMode,
    syncCanvasResolution,
    drawMockupFrame,
  ]);

  const cutoutTransition = useCutoutTransition({
    canvasRef, frameRef: frameBoxRef, scene, rect: activeViewRect,
    ready: gpuReady, failed: !!previewFailed, reduced: cut.reduced,
  });

  // Live-sync newly fetched Nano Banana 3 RGB depth map into GPU renderer for real Optical DoF!
  useEffect(() => {
    if (!gpuReady || !rendererRef.current || !scene?.layers.depthBlob) return;
    let cancelled = false;
    void rendererRef.current
      .uploadDepthMap(scene.layers.depthBlob, scene.layers.maskBlob, scene.layers.depthUrl || '')
      .then((changed) => {
        if (!cancelled && changed) drawMockupFrame();
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [gpuReady, scene?.layers.depthUrl, scene?.layers.depthBlob, scene?.layers.maskBlob, drawMockupFrame]);

  // Dedicated 60fps video playback ticker ONLY when at least one surface contains a video
  useEffect(() => {
    if (!gpuReady || !hasAnyVideo) return;
    let rafId = 0;
    const tick = () => {
      drawMockupFrame({ fromVideoTick: true });
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [gpuReady, hasAnyVideo, drawMockupFrame]);

  // The export dialog owns Escape while open, including its busy state.
  useEffect(() => {
    if (exportOpen) return;
    const anyOverlay = Boolean(
      scene?.crop.active ||
        zoomOn ||
        layersViewOpen ||
        slidersOpen ||
        infoModalOpen ||
        cropMenuOpen
    );
    if (!anyOverlay) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setZoomOn(false);
        setCropMenuOpen(false);
        setLayersViewOpen(false);
        setSlidersOpen(false);
        setInfoModalOpen(false);
        if (scene?.crop.active) updateCrop({ active: false });
      } else if (e.key === 'Enter' && scene?.crop.active) {
        setCropMenuOpen(false);
        updateCrop({ active: false });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [
    scene?.crop.active,
    zoomOn,
    layersViewOpen,
    slidersOpen,
    exportOpen,
    infoModalOpen,
    cropMenuOpen,
  ]);

  useEffect(() => {
    if (!scene?.crop.active) {
      setCropMenuOpen(false);
    }
  }, [scene?.crop.active]);

  useEffect(() => {
    if (!scene?.crop.active) return;
    const finish = (event: PointerEvent) => {
      if (!event.isPrimary || event.button !== 0) return;
      if (event.target instanceof Element && event.target.closest('[data-crop-frame], .studio-crop, .tray-root')) return;
      updateCrop({ active: false });
    };
    document.addEventListener('pointerdown', finish, true);
    return () => document.removeEventListener('pointerdown', finish, true);
  }, [scene?.crop.active, updateCrop]);

  const lastTap = useRef<{ time: number; x: number; y: number } | null>(null);
  if (!scene) return null;

  const toggleCrop = () => {
    if (!artwork.editing && !loupeActive && !editPinsMode && !layersViewOpen && !isTransparent) {
      updateCrop({ active: !scene.crop.active });
    }
  };

  // Apply aspect ratio crop preset centered inside current master
  const applyCropPreset = (preset: (typeof CROP_PRESETS)[number]) => {
    if (preset.id === 'original') {
      updateCrop({ x: 0, y: 0, w: 1, h: 1, aspectLock: 'original' });
      return;
    }
    if (preset.id === 'free') {
      updateCrop({ aspectLock: 'free' });
      return;
    }
    const target = preset.ratio!;
    // Fit largest rectangle of ratio `target` inside current crop center
    let newW = scene.crop.w;
    let newH = (newW * masterAspect) / target;
    if (newH > 1) {
      newH = 1;
      newW = (newH * target) / masterAspect;
    }
    if (newW > 1) {
      newW = 1;
      newH = (newW * masterAspect) / target;
    }
    const cx = scene.crop.x + scene.crop.w * 0.5;
    const cy = scene.crop.y + scene.crop.h * 0.5;
    const nx = Math.max(0, Math.min(1 - newW, cx - newW * 0.5));
    const ny = Math.max(0, Math.min(1 - newH, cy - newH * 0.5));
    updateCrop({ x: nx, y: ny, w: newW, h: newH, aspectLock: preset.id });
  };

  // Tactile crop box drag, 4-corner & 4-edge resize (matches LeftArtworkCanvas handles 1:1)
  const startCropDrag = (
    e: React.PointerEvent,
    handle: 'move' | 'nw' | 'ne' | 'sw' | 'se' | 'n' | 's' | 'w' | 'e'
  ) => {
    e.stopPropagation();
    if (!e.isPrimary || e.button !== 0) return;
    const box = frameBoxRef.current?.getBoundingClientRect();
    if (!box) return;
    const gesture = Symbol();
    const startX = e.clientX;
    const startY = e.clientY;
    const orig = { ...scene.crop };
    const lockedRatio =
      orig.aspectLock === 'free'
        ? null
        : orig.aspectLock === 'original'
          ? masterAspect
          : CROP_PRESETS.find((p) => p.id === orig.aspectLock)?.ratio ?? null;

    let pendingEv: PointerEvent | null = null;
    let moveRaf = 0;

    const applyMove = () => {
      moveRaf = 0;
      const ev = pendingEv;
      if (!ev || useAppStore.getState().scene?.id !== scene.id) return;
      pendingEv = null;

      const dx = (ev.clientX - startX) / box.width;
      const dy = (ev.clientY - startY) / box.height;

      if (handle === 'move') {
        updateCrop({
          x: Math.max(0, Math.min(1 - orig.w, orig.x + dx)),
          y: Math.max(0, Math.min(1 - orig.h, orig.y + dy)),
        }, gesture);
        return;
      }

      let x0 = orig.x;
      let y0 = orig.y;
      let x1 = orig.x + orig.w;
      let y1 = orig.y + orig.h;

      const hasW = handle.includes('w');
      const hasE = handle.includes('e');
      const hasN = handle.includes('n');
      const hasS = handle.includes('s');

      if (hasW) x0 = Math.max(0, Math.min(x1 - 0.12, orig.x + dx));
      if (hasE) x1 = Math.min(1, Math.max(x0 + 0.12, orig.x + orig.w + dx));
      if (hasN) y0 = Math.max(0, Math.min(y1 - 0.12, orig.y + dy));
      if (hasS) y1 = Math.min(1, Math.max(y0 + 0.12, orig.y + orig.h + dy));

      let w = x1 - x0;
      let h = y1 - y0;

      if (lockedRatio) {
        const isVertOnly = (hasN || hasS) && !hasW && !hasE;
        const isHorizOnly = (hasW || hasE) && !hasN && !hasS;

        if (isVertOnly) {
          w = (h * lockedRatio) / masterAspect;
          const cx = orig.x + orig.w * 0.5;
          if (w > 1) {
            w = 1;
            h = (w * masterAspect) / lockedRatio;
            if (hasN) y0 = y1 - h;
          }
          x0 = Math.max(0, Math.min(1 - w, cx - w * 0.5));
        } else if (isHorizOnly) {
          h = (w * masterAspect) / lockedRatio;
          const cy = orig.y + orig.h * 0.5;
          if (h > 1) {
            h = 1;
            w = (h * lockedRatio) / masterAspect;
            if (hasW) x0 = x1 - w;
          }
          y0 = Math.max(0, Math.min(1 - h, cy - h * 0.5));
        } else {
          h = (w * masterAspect) / lockedRatio;
          if (hasN) {
            y0 = y1 - h;
            if (y0 < 0) {
              y0 = 0;
              h = y1;
              w = (h * lockedRatio) / masterAspect;
              if (hasW) x0 = x1 - w;
            }
          } else if (y0 + h > 1) {
            h = 1 - y0;
            w = (h * lockedRatio) / masterAspect;
            if (hasW) x0 = x1 - w;
          }
        }
      }

      updateCrop({
        x: Math.max(0, Math.min(1 - w, x0)),
        y: Math.max(0, Math.min(1 - h, y0)),
        w: Math.max(0.12, Math.min(1, w)),
        h: Math.max(0.12, Math.min(1, h)),
      }, gesture);
    };

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      pendingEv = ev;
      if (!moveRaf) {
        moveRaf = requestAnimationFrame(applyMove);
      }
    };

    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      if (moveRaf) {
        cancelAnimationFrame(moveRaf);
        moveRaf = 0;
      }
      if (pendingEv) applyMove();
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  // Scroll wheel zoom-crop inside crop mode!
  const handleCropWheel = (e: React.WheelEvent) => {
    if (!scene.crop.active || !e.deltaY || e.ctrlKey || e.metaKey) return;
    if (e.timeStamp - cropWheel.current.time > 250) cropWheel.current.gesture = Symbol();
    cropWheel.current.time = e.timeStamp;
    const zoom = e.deltaY > 0 ? 1.06 : 0.94;
    const nw = Math.max(0.15, Math.min(1, scene.crop.w * zoom));
    const nh = Math.max(0.15, Math.min(1, scene.crop.h * zoom));
    const cx = scene.crop.x + scene.crop.w * 0.5;
    const cy = scene.crop.y + scene.crop.h * 0.5;
    updateCrop({
      x: Math.max(0, Math.min(1 - nw, cx - nw * 0.5)),
      y: Math.max(0, Math.min(1 - nh, cy - nh * 0.5)),
      w: nw,
      h: nh,
    }, cropWheel.current.gesture);
  };

  // Interactive 4-corner pin dragging for precision manual perspective tweaks (respects zoomed transparent cutout rect too!)
  const baseSurface = scene.surfaces.find((s) => s.id === activeSurfaceId) || scene.surfaces[0];
  const dropFace = (event: React.DragEvent) =>
    (gpuReady && artwork.pickFace(event)) || (baseSurface && { surface: baseSurface, placement: artwork.placementIndex });
  const showDropFace = (event: React.DragEvent) => {
    const hit = dropFace(event);
    if (hit && (hit.surface !== dropTarget?.surface || hit.placement !== dropTarget.placement)) {
      setDropTarget({ surface: hit.surface, placement: hit.placement });
    }
  };
  const dropCorners = dropTarget && scene.surfaces.length > 1
    ? (dropTarget.surface.placements?.[dropTarget.placement] ?? dropTarget.surface).corners
    : null;
  const placement = baseSurface?.placements?.[artwork.placementIndex];
  const activeSurf = placement ? { ...baseSurface, ...placement } : baseSurface;
  const updatePins = (corners: typeof activeSurf.corners, gesture?: symbol) =>
    updateSurfaceCorners(activeSurf.id, corners, placement ? artwork.placementIndex : undefined, gesture);
  const startPinDrag = (e: React.PointerEvent, cornerIndex: 0 | 1 | 2 | 3) => {
    if (!e.isPrimary || e.button !== 0) return;
    const gesture = Symbol();
    setFocusedPin(cornerIndex);
    (e.currentTarget as HTMLElement).focus();
    e.stopPropagation();
    const box = frameBoxRef.current?.getBoundingClientRect();
    if (!box || !activeSurf) return;
    const vr = activeViewRect;

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId || useAppStore.getState().scene?.id !== scene.id) return;
      const lx = Math.max(0, Math.min(1, (ev.clientX - box.left) / box.width));
      const ly = Math.max(0, Math.min(1, (ev.clientY - box.top) / box.height));
      let nx = Math.max(0, Math.min(1, vr[0] + lx * vr[2]));
      let ny = Math.max(0, Math.min(1, vr[1] + ly * vr[3]));
      if (!ev.altKey) {
        const candidates = [activeSurf.originalCorners?.[cornerIndex], ...(baseSurface.placements ?? []).filter(p => p !== placement).flatMap(p => p.corners),
          ...scene.surfaces.filter((s) => s.id !== activeSurf.id).flatMap((s) => s.corners)].filter(Boolean) as Point2D[];
        for (const pt of candidates) {
          if (Math.abs(pt.x - nx) / vr[2] * box.width < 7) nx = pt.x;
          if (Math.abs(pt.y - ny) / vr[3] * box.height < 7) ny = pt.y;
        }
      }
      const next: [Point2D, Point2D, Point2D, Point2D] = [
        { ...activeSurf.corners[0] },
        { ...activeSurf.corners[1] },
        { ...activeSurf.corners[2] },
        { ...activeSurf.corners[3] },
      ];
      next[cornerIndex] = { x: nx, y: ny };
      void updatePins(next, gesture);
    };
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  // Toggle isolated transparent object mode:
  // Uses pre-computed Gemini cutout mask instantly, or extracts on-demand for legacy cached mockups!
  const handleToggleTransparent = async (animate: boolean) => {
    if (!scene || cutoutBusy) return;
    setLayersViewOpen(false);
    setCutoutError(null);
    const capture = animate ? cutoutTransition.capture : undefined;
    if (scene.layers.objectMaskBlob && scene.layers.objectBbox) {
      capture?.();
      setTransparentBg(!isTransparent);
      return;
    }
    if (!apiKey) {
      setApiModalOpen(true);
      return;
    }
    if (scene.layers.perception) return updateMap('cutout', true, capture);
    if (!await requestAiConsent() || useAppStore.getState().scene !== scene) return;
    if (!window.confirm('Send this photo to Google to remove the background? API charges may apply.')) return;
    setExtracting(true);
    try {
      const { extractObjectCutoutForScene } = await import('../../engine/gemini/pipeline');
      const cutout = await extractObjectCutoutForScene({ apiKey, scene });
      if (useAppStore.getState().scene?.id === scene.id) {
        capture?.();
        setSceneObjectCutout(cutout);
      } else URL.revokeObjectURL(cutout.objectMaskUrl);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not isolate the object.', 'error');
      window.setTimeout(() => setCutoutError(null), 4000);
    } finally {
      setExtracting(false);
    }
  };

  const updateMap = async (key: MapAction, enableCutout = false, capture?: () => void) => {
    if (pendingMap || useAppStore.getState().scene !== scene) return;
    const local = key === 'savedIds' || key === 'lighting';
    if (!local) {
      if (!apiKey) {
        setApiModalOpen(true);
        return;
      }
      if (!await requestAiConsent() || useAppStore.getState().scene !== scene) return;
      const request = key === 'mask' ? 'a new printable alpha mask' : 'a new ' + mapNames[key] + ' map';
      if (!window.confirm('Send the photo to Google for ' + request + '? API charges may apply.')) return;
    }
    const job = { key, sceneId: scene.id, started: performance.now(), applying: local };
    dismissMapError.current?.();
    setFailedMap(undefined);
    setPendingMap(job);
    let receivedMask: Blob | undefined;
    try {
      const { useSavedSurfaceIds, regenerateMap, rebuildLighting } = await import('../../engine/gemini/pipeline');
      const next = key === 'lighting' ? await rebuildLighting(scene)
        : key === 'savedIds' ? await useSavedSurfaceIds(scene) : await regenerateMap(
        apiKey, scene, key, png => {
          if (key === 'mask') receivedMask = png;
          setPendingMap({ ...job, applying: true });
        }
      );
      const state = useAppStore.getState();
      if (state.scene !== scene) {
        releaseSceneUrls(next, [scene, ...state.scenes]);
        notify('The scene changed. Your newer edits were kept.', 'info');
      } else {
        capture?.();
        state.replaceMappedScene(scene, enableCutout ? { ...next, transparentBg: true } : next);
        if (key === 'mask' || key === 'savedIds') {
          setRejectedMask(undefined);
          setMaskOverlay(false);
        }
        notify(key === 'lighting' ? 'Lighting rebuilt from saved plates.'
          : key === 'white' ? 'Blank template and lighting updated.'
          : key === 'savedIds' ? 'Using the original Surface IDs.' : mapNames[key] + ' updated.', 'success');
      }
    } catch (e) {
      const fallback = key === 'savedIds' ? 'Could not apply the saved surface map.' : 'Could not regenerate map.';
      const reason = e instanceof Error ? e.message : fallback;
      if (useAppStore.getState().scene?.id === scene.id) {
        setFailedMap(key);
        if (receivedMask) setRejectedMask({ png: receivedMask, reason });
      }
      dismissMapError.current = notify(reason, 'error');
    } finally {
      setPendingMap(undefined);
    }
  };
  const downloadMask = async () => {
    try {
      const { rgba, width, height } = await appliedMaskPixels(scene);
      for (let i = 0; i < rgba.length; i += 4) {
        rgba[i] = rgba[i + 1] = rgba[i + 2] = rgba[i + 3];
        rgba[i + 3] = 255;
      }
      triggerBrowserDownload(await rgbaToBlob(rgba, width, height), 'studio-mask.png');
    } catch {
      notify('Could not save the mask.', 'error');
    }
  };
  const mapAction = layer.key ?? layer.source;
  const busyKey = pendingMap?.sceneId === scene.id ? (pendingMap.key === 'savedIds' ? 'mask'
    : pendingMap.key === 'lighting' ? (debugView === 3 ? 'black' : 'white') : pendingMap.key) : undefined;
  const activeJob = busyKey && busyKey === mapAction ? pendingMap : undefined;
  const perception = scene.layers.perception;
  const canUseIds = debugView === 1 && perception?.maps.regions && !perception.maps.mask && !perception.maskSource;
  const available = hasLayerPreview(layer, debugView);
  const currentImage = layerImage?.blob === blob ? layerImage : undefined;
  const layerSize = available
    ? currentImage?.size ?? (blob ? 'Loading…' : `${scene.masterWidth} × ${scene.masterHeight}`)
    : layer.error ? 'Failed' : 'Unavailable';
  const saveLayer = debugView === 1 ? downloadMask
    : (debugView >= 7 || (debugView === 5 && perception?.template)) && blob
      ? () => triggerBrowserDownload(blob, layer.title + (blob.type === 'image/webp' ? '.webp' : '.png')) : undefined;
  const shades = getSceneControlShades(scene.palette);
  const toolTheme = {
    '--ui-track': shades.controlBg,
    '--ui-ink': shades.accentLight,
    '--ui-surface': shades.panelDark,
  } as React.CSSProperties;
  const generateButton = layersViewOpen && mapAction && perception && !activeJob && (
    <MapButton frame={frameBoxRef} mobile={trayLayout} theme={toolTheme}
      label={failedMap === mapAction || layer.error ? 'Retry' : perception.maps[mapAction] ? 'Regenerate' : 'Generate'}
      name={mapNames[mapAction]} disabled={!!pendingMap} onClick={() => void updateMap(mapAction)} />
  );
  const layerPanel = (
    <ResponsivePanel open={layersViewOpen} onDismiss={() => setLayersViewOpen(false)}
      palette={shades} label="View layers" trayClassName="studio-layers" trayOverlay={generateButton}
      desktop={{ compact: true, className: 'studio-layers absolute left-1/2 -translate-x-1/2 bottom-[var(--ui-layout-controls-popover)] z-40 max-h-[calc(100%-104px)] overflow-y-auto font-ui' }}>
      <div className="layer-controls" style={toolTheme}>
        <LayerStrip entries={entries} view={debugView} onChange={setDebugView} scene={scene}
          ready={gpuReady} canvas={canvasRef} renderer={rendererRef} restore={drawMockupFrame} busyKey={busyKey} />
        <div className="layer-caption">
          <div className="layer-name" aria-live="polite" title={layer.origin}>
            <motion.span key={layer.title} {...cut.label}>{layer.title}</motion.span>
            <span className="ui-type-caption opacity-80">{layerSize}</span>
          </div>
          {debugView === 1 && <PillButton size="compact" active={maskOverlay} aria-pressed={maskOverlay}
            onClick={() => setMaskOverlay(!maskOverlay)} disabled={!!activeJob}>Overlay</PillButton>}
          {saveLayer && <IconButton aria-label="Save PNG" title="Save PNG" disabled={!!activeJob} onClick={saveLayer}>
            <Icon name="download" size="inline" />
          </IconButton>}
        </div>
        {debugView === 0 && entries.map((entry, index) => {
          const key = entry.key;
          if (!key || !entry.error || hasLayerPreview(entry, index)) return null;
          return <PillButton key={key} size="compact" title={entry.error} disabled={!!pendingMap}
            onClick={() => void updateMap(key)}>
            {busyKey === key ? 'Retrying' : 'Retry'} {entry.title}
          </PillButton>;
        })}
        {canUseIds && <PillButton disabled={!!pendingMap} onClick={() => void updateMap('savedIds')}
          title="Use the original color segmentation from Google without a new request">Use saved Surface IDs</PillButton>}
        {debugView === 1 && perception?.maskSource === 'regions' &&
          <p className="ui-type-caption px-[var(--ui-space-3)]">Mask built locally from Surface IDs. Generating a separate AI mask may incur a charge.</p>}
        {debugView === 5 && perception?.template === 'neutral' &&
          <p className="ui-type-caption px-[var(--ui-space-3)]">Using a plain white fill. Generate the white plate to restore lighting and texture.</p>}
        {(debugView === 2 || debugView === 3) && perception?.maps.white && !perception.errors.white &&
          <PillButton disabled={!!pendingMap} onClick={() => void updateMap('lighting')}
            title="Recalculate shadows and glare locally from saved plates without an API request">Rebuild lighting</PillButton>}
        {layer.error && !activeJob && <p role="alert" className="ui-type-caption px-[var(--ui-space-3)]">{layer.error}</p>}
        {mapAction === 'mask' && rejectedMask && !activeJob && <div className="ui-type-caption p-[var(--ui-space-3)]">
          <p>Previous mask kept. {rejectedMask.reason}</p>
          <button type="button" className="underline cursor-pointer"
            onClick={() => triggerBrowserDownload(rejectedMask.png, 'studio-mask-unapplied.png')}>
            Save unapplied AI mask
          </button>
        </div>}
      </div>
    </ResponsivePanel>
  );

  return (
    <div
      ref={viewportRef}
      onPointerDown={() => {
        // Clicking anywhere outside controls/drawers dismisses open adjustments, layer view, info, menus & object selection!
        setSelectedElementId(null);
        setLayersViewOpen(false);
        setSlidersOpen(false);
        setExportOpen(false);
        setInfoModalOpen(false);
        setCropMenuOpen(false);
      }}
      onDragEnter={(e) => {
        if (!isArtworkDrag(e.dataTransfer)) return;
        e.preventDefault();
        dragDepthRef.current += 1;
        showDropFace(e);
      }}
      onDragOver={(e) => {
        if (!isArtworkDrag(e.dataTransfer)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        showDropFace(e);
      }}
      onDragLeave={(e) => {
        if (!isArtworkDrag(e.dataTransfer)) return;
        e.preventDefault();
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) setDropTarget(null);
      }}
      onDrop={(e) => {
        e.preventDefault();
        dragDepthRef.current = 0;
        setDropTarget(null);
        const target = dropFace(e)?.surface;
        if (!target) return;
        const files = artworkFiles(e.dataTransfer);
        if (!files.length) {
          if (isArtworkDrag(e.dataTransfer)) notify('Drop an image or video file, or copy the image and paste it here.', 'info');
          return;
        }
        if (target.id !== activeSurfaceId) useAppStore.getState().setActiveSurfaceId(target.id);
        for (const file of files) onAddFile(target.id, file);
        setJustDroppedRight(true);
        window.setTimeout(() => setJustDroppedRight(false), 180);
      }}
      className={`relative w-full h-full overflow-clip flex items-center justify-center select-none ${
        isMobile
          ? 'studio-preview'
          : 'px-[56px] lg:px-[84px] py-[var(--ui-space-10)] '
      }`}
      style={{ ...toolTheme, backgroundColor: shades.rightBg, '--layer-inset': stripInset + 'px' } as React.CSSProperties}
      onWheel={handleCropWheel}
    >
      {/* Mobile navigation */}
      {isMobile && (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          className="studio-nav absolute z-30 flex items-center"
        >
          <IconButton onClick={goBack} aria-label="Back">
            <Icon name="back" />
          </IconButton>
          <IconButton
            onClick={() => setInfoModalOpen(!infoModalOpen)}
            aria-label="Canvas Info & Sample Image"
            aria-expanded={infoModalOpen}
            title="Canvas dimensions (3×) and sample image"
            active={infoModalOpen}
          >
            <Icon name="canvasInfo" />
          </IconButton>
          <button
            aria-label="Mockup Vision"
            onClick={() => setStage('home')}
            style={{ color: shades.accentLight, lineHeight: 0.92 }}
            className="max-[320px]:hidden font-display ui-type-body tracking-[-0.02em] text-left cursor-pointer opacity-80 ml-0.5"
          >
            <Wordmark />
          </button>
        </div>
      )}
      {/* Ambient Blurred Full-Bleed Backdrop (tiny 128px proxy — crisp scale settle, zero opacity fade!) */}
      {backdropUrl && (
        <motion.img
          src={backdropUrl}
          alt=""
          aria-hidden
          decoding="async"
          initial={{ scale: 1.18 }}
          animate={{ scale: 1.1, transition: MATCH_CUT_IN }}
          className="pointer-events-none absolute inset-[-18%] w-[136%] h-[136%] object-cover opacity-30 blur-[48px]"
        />
      )}

      <StudioGallery frame={frame} stage={stageSize} mobile={isMobile} scene={scene} scenes={scenes}
        enabled={browsing} preview={gpuReady ? 'ready' : previewFailed ? 'failed' : 'loading'}
        mediaReady={mediaReady} media={mediaByElementId} version={mediaVersion}>
        <div ref={cutoutTransition.host} aria-hidden className="pointer-events-none absolute inset-0 flex items-center justify-center" />
        <motion.div
          ref={frameBoxRef}
          onPointerDown={(e) => {
            if (loupeActive) e.stopPropagation();
          }}
          onDoubleClick={e => {
            // Touch browsers may also synthesize a double click after the second tap.
            if (!lastTap.current || e.timeStamp - lastTap.current.time > 500) toggleCrop();
          }}
          onPointerUp={e => {
            if (e.pointerType !== 'touch' || !e.isPrimary || e.target !== canvasRef.current) return;
            const prior = lastTap.current;
            lastTap.current = { time: e.timeStamp, x: e.clientX, y: e.clientY };
            if (prior && e.timeStamp - prior.time < 350 && Math.hypot(e.clientX - prior.x, e.clientY - prior.y) < 24) toggleCrop();
          }}
          animate={{ scale: dragHoverRight && !dropCorners ? 1.024 : justDroppedRight ? 0.98 : 1 }}
          transition={SNAP_LAYOUT}
          style={{ zIndex: 10, backgroundColor: !gpuReady || isTransparent ? 'transparent' : shades.rightBg }}
          className={`absolute inset-0 w-full h-full ${
            isTransparent && !layersViewOpen ? 'rounded-none' : 'rounded-[var(--ui-radius-canvas)]'
          }`}
        >
          <div
            className={`relative w-full h-full ${
              isTransparent && !layersViewOpen ? 'overflow-visible' : 'rounded-[var(--ui-radius-canvas)] overflow-hidden'
            }`}
          >
            {previewFailed && scenes.length === 1 && (
              <img
                src={scene.layers.masterUrl}
                alt=""
                className="absolute inset-0 w-full h-full object-cover"
              />
            )}
            <canvas
              ref={canvasRef}
              onPointerDown={browsing ? undefined : artwork.onPointerDown}
              onClick={browsing ? artwork.onClick : undefined}
              onPointerMove={artwork.onPointerMove}
              className="absolute inset-0 w-full h-full block"
              style={{
                visibility: gpuReady ? 'visible' : 'hidden',
                cursor: loupeActive ? 'none' : undefined,
                touchAction: !browsing && (loupeActive || interactive) ? 'none' : undefined,
              }}
            />

            <OpeningPasses key={projectRevision} scene={scene} ready={gpuReady}
              interrupted={!!previewFailed || !!debugView || layersViewOpen || editPinsMode || zoomOn || scene.crop.active} />
            {(debugView>=7 || !available) &&
              <div className="pointer-events-none absolute inset-0 overflow-hidden grid place-items-center text-white ui-type-body"
                style={{background:'repeating-conic-gradient(#252525 0 25%,#383838 0 50%) 0 / 24px 24px'}}>
                {currentImage ? <img src={currentImage.url} alt={layer.title} className="absolute max-w-none"
                  style={{left:-100*activeViewRect[0]/activeViewRect[2]+'%',top:-100*activeViewRect[1]/activeViewRect[3]+'%',
                    width:100/activeViewRect[2]+'%',height:100/activeViewRect[3]+'%'}}/>
                  : available?'Loading…':layer.title+' unavailable'}
              </div>}
            {!trayLayout && generateButton}
            <AnimatePresence>
              {activeJob && mapAction && <MapProgress key={activeJob.started} job={activeJob} name={mapNames[mapAction]} />}
            </AnimatePresence>
            {dropTarget && !layersViewOpen && (
              <div className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center">
                {dropCorners ? (
                  <svg className="absolute inset-0 size-full" aria-hidden>
                    <polygon points={dropCorners.map(artwork.toFrame).map(p => `${p.x},${p.y}`).join(' ')}
                      fill={shades.accentLight} fillOpacity={0.3} stroke={shades.accentLight} strokeWidth={2} strokeLinejoin="round" />
                  </svg>
                ) : <div
                  className="absolute inset-0 opacity-18"
                  style={{ backgroundColor: shades.accentLight }}
                />}
                <span
                  style={{ borderColor: shades.accentLight }}
                  className="absolute top-4 left-4 w-6 h-6 border-t-[3px] border-l-[3px] rounded-tl-[6px]"
                />
                <span
                  style={{ borderColor: shades.accentLight }}
                  className="absolute top-4 right-4 w-6 h-6 border-t-[3px] border-r-[3px] rounded-tr-[6px]"
                />
                <span
                  style={{ borderColor: shades.accentLight }}
                  className="absolute bottom-4 left-4 w-6 h-6 border-b-[3px] border-l-[3px] rounded-bl-[6px]"
                />
                <span
                  style={{ borderColor: shades.accentLight }}
                  className="absolute bottom-4 right-4 w-6 h-6 border-b-[3px] border-r-[3px] rounded-br-[6px]"
                />
                <motion.div
                  {...cut.label}
                  style={{
                    alignSelf: dropCorners ? 'flex-start' : 'center',
                    marginTop: dropCorners ? 'var(--ui-space-4)' : undefined,
                    backgroundColor: shades.panelDark,
                    color: shades.accentLight,
                    borderColor: shades.accentLight,
                  }}
                  className="relative px-[var(--ui-space-4)]  py-[var(--ui-space-2)]  rounded-full border ui-type-body font-ui font-medium tracking-[-0.01em] shadow-[0_14px_38px_rgba(0,0,0,0.44)]"
                >
                  {dropCorners ? `Drop on face ${dropTarget.surface.label}` : 'Drop to fill'}
                </motion.div>
              </div>
            )}
          </div>

          {loupeActive && available && <PreviewLoupe mapImage={debugView >= 7 ? currentImage?.image : undefined} scene={scene} media={mediaByElementId} originals={staticBitmapsByElementId}
            mediaVersion={mediaVersion} debugView={renderView} source={canvasRef} refresh={refreshLoupe} width={frameW} height={frameH} palette={shades} />}
          {selection && <ProjectedSelection mockup
            geometry={projectSelection(selection.element, selection.projection.aspect, selection.projection.project, selection.guides, selection.projection.shape)}
            color={shades.accentLight} ring={shades.panelDark} onStart={artwork.startHandle}
          />}

          {/* Tactile Interactive Crop & Zoom Overlay — matching LeftArtworkCanvas scene-extracted handles 1:1 */}
          {scene.crop.active && !layersViewOpen && (() => {
            const cropFill = shades.accentLight;
            const cropRing = shades.panelDark;
            return (
              <div className="absolute inset-0 z-20">
                {/* Dimmed exterior masks clipped neatly to the rounded mockup card */}
                <div className="pointer-events-none absolute inset-0 rounded-[var(--ui-radius-canvas)] overflow-hidden">
                  <div
                    className="absolute left-0 right-0 top-0 bg-black/60"
                    style={{ height: `${scene.crop.y * 100}%` }}
                  />
                  <div
                    className="absolute left-0 right-0 bottom-0 bg-black/60"
                    style={{ height: `${(1 - scene.crop.y - scene.crop.h) * 100}%` }}
                  />
                  <div
                    className="absolute left-0 bg-black/60"
                    style={{
                      top: `${scene.crop.y * 100}%`,
                      height: `${scene.crop.h * 100}%`,
                      width: `${scene.crop.x * 100}%`,
                    }}
                  />
                  <div
                    className="absolute right-0 bg-black/60"
                    style={{
                      top: `${scene.crop.y * 100}%`,
                      height: `${scene.crop.h * 100}%`,
                      width: `${(1 - scene.crop.x - scene.crop.w) * 100}%`,
                    }}
                  />
                </div>

                {/* Active Crop Frame + Rule-of-Thirds + Tactile Scene-Tinted Handles */}
                <div
                  data-crop-frame
                  onPointerDown={(e) => startCropDrag(e, 'move')}
                  style={{
                    left: `${scene.crop.x * 100}%`,
                    top: `${scene.crop.y * 100}%`,
                    width: `${scene.crop.w * 100}%`,
                    height: `${scene.crop.h * 100}%`,
                    border: `1.5px solid ${cropFill}`,
                    boxShadow: '0 0 0 1px rgba(0,0,0,0.28), inset 0 0 0 1px rgba(0,0,0,0.14)',
                  }}
                  className="absolute rounded-[2px] cursor-move"
                >
                  {/* Subtle rule of thirds tinted to extracted shade */}
                  <div className="pointer-events-none absolute inset-0">
                    <div
                      className="absolute inset-y-0 left-1/3 border-l opacity-35"
                      style={{ borderColor: cropFill }}
                    />
                    <div
                      className="absolute inset-y-0 left-2/3 border-l opacity-35"
                      style={{ borderColor: cropFill }}
                    />
                    <div
                      className="absolute inset-x-0 top-1/3 border-t opacity-35"
                      style={{ borderColor: cropFill }}
                    />
                    <div
                      className="absolute inset-x-0 top-2/3 border-t opacity-35"
                      style={{ borderColor: cropFill }}
                    />
                  </div>

                  {/* 4 Tactile Edge Resize Pills (n, s, w, e) matching Left Canvas */}
                  <div
                    onPointerDown={(e) => startCropDrag(e, 'n')}
                    className="group absolute -top-2.5 left-4 right-4 h-5 cursor-ns-resize flex items-center justify-center"
                  >
                    <div
                      style={{ backgroundColor: cropFill, borderColor: cropRing }}
                      className="w-7 h-[8px] rounded-full border-[1.75px] shadow-[0_2px_8px_rgba(0,0,0,0.34)] group-hover:scale-115 transition-transform duration-100"
                    />
                  </div>
                  <div
                    onPointerDown={(e) => startCropDrag(e, 's')}
                    className="group absolute -bottom-2.5 left-4 right-4 h-5 cursor-ns-resize flex items-center justify-center"
                  >
                    <div
                      style={{ backgroundColor: cropFill, borderColor: cropRing }}
                      className="w-7 h-[8px] rounded-full border-[1.75px] shadow-[0_2px_8px_rgba(0,0,0,0.34)] group-hover:scale-115 transition-transform duration-100"
                    />
                  </div>
                  <div
                    onPointerDown={(e) => startCropDrag(e, 'w')}
                    className="group absolute top-4 bottom-4 -left-2.5 w-5 cursor-ew-resize flex items-center justify-center"
                  >
                    <div
                      style={{ backgroundColor: cropFill, borderColor: cropRing }}
                      className="h-7 w-[8px] rounded-full border-[1.75px] shadow-[0_2px_8px_rgba(0,0,0,0.34)] group-hover:scale-115 transition-transform duration-100"
                    />
                  </div>
                  <div
                    onPointerDown={(e) => startCropDrag(e, 'e')}
                    className="group absolute top-4 bottom-4 -right-2.5 w-5 cursor-ew-resize flex items-center justify-center"
                  >
                    <div
                      style={{ backgroundColor: cropFill, borderColor: cropRing }}
                      className="h-7 w-[8px] rounded-full border-[1.75px] shadow-[0_2px_8px_rgba(0,0,0,0.34)] group-hover:scale-115 transition-transform duration-100"
                    />
                  </div>

                  {/* 4 Simple, Larger, Tactile Circular Corner Handles (nw, ne, sw, se) */}
                  {(
                    [
                      ['nw', '-top-[14px] -left-[14px] cursor-nwse-resize'],
                      ['ne', '-top-[14px] -right-[14px] cursor-nesw-resize'],
                      ['sw', '-bottom-[14px] -left-[14px] cursor-nesw-resize'],
                      ['se', '-bottom-[14px] -right-[14px] cursor-nwse-resize'],
                    ] as const
                  ).map(([corner, cls]) => (
                    <div
                      key={corner}
                      onPointerDown={(e) => startCropDrag(e, corner)}
                      className={`group absolute w-[28px] h-[28px] flex items-center justify-center ${cls}`}
                    >
                      <div
                        style={{ backgroundColor: cropFill, borderColor: cropRing }}
                        className="w-[16px] h-[16px] rounded-full border-2 shadow-[0_3px_10px_rgba(0,0,0,0.38)] group-hover:scale-125 group-active:scale-110 transition-transform duration-100"
                      />
                    </div>
                  ))}
                </div>
              </div>
            );
          })()}

        {/* Precision Corner Pin Fine-Tuning Overlay */}
        {editPinsMode && !layersViewOpen && activeSurf && (() => {
          const vr = activeViewRect;
          const mapPin = (pt: Point2D) => ({
            x: ((pt.x - vr[0]) / Math.max(1e-5, vr[2])) * 100,
            y: ((pt.y - vr[1]) / Math.max(1e-5, vr[3])) * 100,
          });
          const mapped = activeSurf.corners.map(mapPin);
          return (
            <div className="absolute inset-0 z-20" onPointerDown={placement ? artwork.pickPlacement : undefined}>
              <svg className="w-full h-full pointer-events-none" viewBox="0 0 100 100" preserveAspectRatio="none">
                <polygon
                  points={mapped.map((c) => `${c.x},${c.y}`).join(' ')}
                  fill="rgba(255,255,255,0.08)"
                  stroke={shades.accentLight}
                  strokeWidth="0.45"
                  strokeDasharray="1.4 1"
                />
              </svg>
              {mapped.map((pt, idx) => (
                <div
                  key={idx}
                  role="button"
                  tabIndex={0}
                  aria-label={`Corner ${idx + 1}. Arrow keys to adjust, Shift for larger steps, Home to reset.`}
                  onFocus={() => setFocusedPin(idx)}
                  onDoubleClick={() => { if (activeSurf.originalCorners) void updatePins(activeSurf.originalCorners.map((p) => ({ ...p })) as typeof activeSurf.corners); }}
                  onKeyDown={(e) => {
                    if (e.ctrlKey || e.metaKey) return;
                    const next = activeSurf.corners.map((p) => ({ ...p })) as typeof activeSurf.corners;
                    if (e.key === 'Home' && activeSurf.originalCorners) { e.preventDefault(); next[idx] = { ...activeSurf.originalCorners[idx] }; }
                    else if (e.key.startsWith('Arrow')) {
                      e.preventDefault(); const step = e.shiftKey ? 10 : 1;
                      next[idx].x = Math.max(0, Math.min(1, next[idx].x + (e.key === 'ArrowRight' ? step : e.key === 'ArrowLeft' ? -step : 0) / scene.masterWidth));
                      next[idx].y = Math.max(0, Math.min(1, next[idx].y + (e.key === 'ArrowDown' ? step : e.key === 'ArrowUp' ? -step : 0) / scene.masterHeight));
                    } else return;
                    e.stopPropagation();
                    void updatePins(next);
                  }}
                  onPointerDown={(e) => startPinDrag(e, idx as 0 | 1 | 2 | 3)}
                  style={{
                    left: `${pt.x}%`,
                    top: `${pt.y}%`,
                    backgroundColor: shades.accentLight,
                    borderColor: focusedPin === idx ? shades.accentLight : shades.panelDark,
                    color: shades.panelDark,
                  }}
                  className="absolute -translate-x-1/2 -translate-y-1/2 w-5 h-5 rounded-full border-2 shadow-lg cursor-grab active:cursor-grabbing flex items-center justify-center ui-type-handle font-bold"
                >
                  {idx + 1}
                </div>
              ))}
            </div>
          );
        })()}
        </motion.div>
      </StudioGallery>

      {/* Crop choices sit above the tool row. */}
      {scene.crop.active && (() => {
        const activePreset =
          CROP_PRESETS.find((p) => p.id === scene.crop.aspectLock) || CROP_PRESETS[0];
        return (
          <motion.div
            onPointerDown={(e) => e.stopPropagation()}
            {...cut.label}
            className="studio-crop absolute bottom-[var(--ui-layout-controls-popover)] left-1/2 -translate-x-1/2 z-30 flex items-center gap-2.5 font-ui"
          >
            {/* Spacious visual Aspect Ratio Selection Modal themed with scene OKLCH mini-palette */}
            <div className="relative">
              <SelectionDeck
                open={cropMenuOpen}
                onClose={() => setCropMenuOpen(false)}
                title="Crop Aspect Ratio"
                options={CROP_PRESETS.map(
                  (p): SelectionOption<CropState['aspectLock']> => ({
                    value: p.id,
                    label: p.label,
                    ratio: p.id === 'original' ? masterAspect : p.ratio,
                    dashed: p.id === 'free',
                  })
                )}
                value={scene.crop.aspectLock}
                onSelect={(id) => {
                  const found = CROP_PRESETS.find((p) => p.id === id);
                  if (found) applyCropPreset(found);
                }}
                columns={4}
                align="center"
                theme={shades}
              />

              <motion.button
                whileTap={{ scale: 0.94 }}
                transition={SNAP_TAP}
                onClick={() => setCropMenuOpen((o) => !o)}
                aria-haspopup={trayLayout ? 'dialog' : 'listbox'}
                aria-expanded={cropMenuOpen}
                style={{
                  backgroundColor: cropMenuOpen ? shades.accent : shades.controlBg,
                  color: cropMenuOpen ? shades.panelDark : shades.accent,
                }}
                className="h-[var(--ui-control-icon)] px-[var(--ui-space-4)]  rounded-full ui-type-body font-medium flex items-center gap-2.5 shadow-[0_6px_22px_rgba(0,0,0,0.26)] cursor-pointer transition-colors"
              >
                <span>{activePreset.label}</span>
                <Icon name="expand" size="inline" />
              </motion.button>
            </div>

            {/* Clean circular 44px Check confirm button themed with scene mini-palette */}
            <button
              onClick={() => {
                setCropMenuOpen(false);
                updateCrop({ active: false });
              }}
              style={{
                backgroundColor: shades.accent,
                color: shades.panelDark,
              }}
              title="Confirm crop (Enter)"
              aria-label="Confirm crop"
              className="btn-tactile ui-tool"
            >
              <Icon name="check" size="compact" />
            </button>
          </motion.div>
        );
      })()}

      <IconButton
        onPointerDown={(e) => e.stopPropagation()}
        className="studio-export-action absolute z-30 top-[var(--ui-layout-controls-inset)] right-[var(--ui-layout-controls-inset)]"
        onClick={() => {
          if (!exportOpen) setExportTab(hasAnyVideo ? 'video' : 'image');
          setExportOpen(!exportOpen);
        }}
        data-tip="Save & export"
        aria-label="Export or save project"
        aria-haspopup="dialog"
        aria-expanded={exportOpen}
        active={exportOpen}
      >
        <Icon name="saveProject" />
      </IconButton>

      <div
        role="group" aria-label="Editing tools"
        onPointerDown={(e) => e.stopPropagation()}
        className="studio-tools absolute z-30 flex"
      >
        <IconButton
          aria-label="Zoom"
          data-tip="Zoom"
          active={zoomOn}
          aria-pressed={zoomOn}
          disabled={!gpuReady}
          onClick={() => {
            if (scene.crop.active) updateCrop({ active: false });
            if (editPinsMode) setEditPinsMode(false);
            if (layersViewOpen) setLayersViewOpen(false);
            setZoomOn(!zoomOn);
          }}
        >
          <Icon name="zoom" />
        </IconButton>

        {/* Isolate the object or restore the background */}
        <IconButton
          key="btn-transparent-cutout"
          disabled={cutoutBusy}
          onClick={e => void handleToggleTransparent(e.detail > 0)}
          active={isTransparent}
          aria-pressed={isTransparent}
          aria-busy={cutoutBusy}
          className="disabled:cursor-wait"
          data-tip={cutoutBusy ? 'Isolating…' : isTransparent ? 'Restore background' : 'Remove background'}
          aria-label="Transparent Background Cutout"
        >
          <Icon name={cutoutBusy ? 'loading' : 'cutout'} />
        </IconButton>

        <IconButton
          onClick={() => {
            setZoomOn(false);
            updateCrop({ active: false });
            setEditPinsMode(!editPinsMode);
          }}
          active={editPinsMode}
          aria-pressed={editPinsMode}
          data-tip="Corner pins"
          aria-label="Corner Pins"
        >
          <Icon name="pins" />
        </IconButton>

        {/* Flat layer inspector */}
        <IconButton
          onClick={() => {
            setZoomOn(false);
            updateCrop({ active: false });
            setLayersViewOpen(!layersViewOpen);
          }}
          active={layersViewOpen}
          aria-expanded={layersViewOpen}
          aria-haspopup="dialog"
          data-tip="Layers"
          aria-label="View layers"
        >
          <Icon name={!layersViewOpen && busyKey && !cutoutBusy ? 'loading' : 'layers'} />
        </IconButton>

        <IconButton
          onClick={() => setSlidersOpen(!slidersOpen)}
          active={slidersOpen}
          aria-expanded={slidersOpen}
          data-tip="Adjustments"
          aria-label="Surface Realism Sliders"
        >
          <Icon name="adjustments" />
        </IconButton>
      </div>

      {layerPanel}
      {/* Drawers & Popovers */}
      <ExportPopover
        ready={gpuReady && !pendingMap}
        mediaByElementId={mediaByElementId}
        staticBitmapsByElementId={staticBitmapsByElementId}
      />
      <SlidersDrawer />
    </div>
  );
};
