import { designTokens } from '../../design/tokens';
import { transformCanvasElement, type ElementHandle as HandleType, type SnapGuides } from '../../engine/canvasInteraction';
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import { useAppStore } from '../../store/useAppStore';
import { isImageFile, isVideoFile } from '../../engine/imageUtils';
import { safeFileName } from '../../engine/fileName';
import { IconButton } from '../ui/Controls';
import { getSceneControlShades } from '../../engine/paletteUtils';
import { useStudioSize } from '../../hooks/useStudioSize';
import { useFileDragState } from '../../hooks/useFileDragState';
import { useIsMobile } from '../../hooks/useIsMobile';
import { exportFlatNet, hasBoxLayout } from '../../engine/flatNet';
import { triggerBrowserDownload } from '../../engine/gpu/exporter';
import { notify } from '../../store/useNotificationStore';
import { Icon } from '../Icons';
import { deferredView } from '../ui/DeferredView';
import { SNAP_MAGNET, useMatchCut } from '../motionConfig';
import type { CanvasElement } from '../../types/mockup';

const Proxy3DCanvas = deferredView(() => import('../../engine/three/Proxy3DCanvas')
  .then(m => m.Proxy3DCanvas), 'Loading 3D artwork');
export const preload3D = Proxy3DCanvas.preload;

/**
 * Renders a live, frame-exact canvas mirror of the single shared hardware-decoded <video>
 * element so the Left Canvas and Right WebGL2 Mockup stay 100% synchronized with zero
 * duplicate decoders and zero React `muted` autoplay bugs.
 */
const VideoLayerMirror: React.FC<{
  source: TexImageSource | undefined;
  fallbackUrl: string;
}> = ({ source, fallbackUrl }) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const fallbackVidRef = useRef<HTMLVideoElement>(null);
  const masterVideo = source instanceof HTMLVideoElement ? source : null;

  useLayoutEffect(() => {
    if (!masterVideo) {
      const fv = fallbackVidRef.current;
      if (fv) {
        fv.muted = true;
        fv.defaultMuted = true;
        fv.playsInline = true;
        void fv.play().catch(() => {});
      }
      return;
    }

    // Ensure master video is actively playing
    if (masterVideo.paused && masterVideo.readyState >= 1) {
      masterVideo.muted = true;
      void masterVideo.play().catch(() => {});
    }

    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let cancelled = false;
    let rafId = 0;
    let rvfcId: number | null = null;
    let lastTime = -1;

    const drawFrame = () => {
      if (cancelled) return;
      if (masterVideo.readyState >= 2 && masterVideo.videoWidth > 0) {
        const maxDim = 720;
        const s = Math.min(1, maxDim / Math.max(masterVideo.videoWidth, masterVideo.videoHeight));
        const tw = Math.max(2, Math.round(masterVideo.videoWidth * s));
        const th = Math.max(2, Math.round(masterVideo.videoHeight * s));
        if (canvas.width !== tw || canvas.height !== th) {
          canvas.width = tw;
          canvas.height = th;
        }
        if (masterVideo.currentTime !== lastTime) {
          lastTime = masterVideo.currentTime;
          try {
            ctx.drawImage(masterVideo, 0, 0, tw, th);
          } catch {
            // frame decoding
          }
        }
      }
    };

    const rVfc = (
      masterVideo as HTMLVideoElement & {
        requestVideoFrameCallback?: (cb: () => void) => number;
        cancelVideoFrameCallback?: (id: number) => void;
      }
    ).requestVideoFrameCallback;

    const onEventDraw = () => drawFrame();
    masterVideo.addEventListener('loadeddata', onEventDraw);
    masterVideo.addEventListener('play', onEventDraw);
    masterVideo.addEventListener('seeked', onEventDraw);

    if (typeof rVfc === 'function') {
      const onVideoFrame = () => {
        if (cancelled) return;
        drawFrame();
        rvfcId = rVfc.call(masterVideo, onVideoFrame);
      };
      drawFrame();
      rvfcId = rVfc.call(masterVideo, onVideoFrame);
    } else {
      const loop = () => {
        if (cancelled) return;
        drawFrame();
        rafId = requestAnimationFrame(loop);
      };
      loop();
    }

    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
      masterVideo.removeEventListener('loadeddata', onEventDraw);
      masterVideo.removeEventListener('play', onEventDraw);
      masterVideo.removeEventListener('seeked', onEventDraw);
      const cVfc = (
        masterVideo as HTMLVideoElement & {
          cancelVideoFrameCallback?: (id: number) => void;
        }
      ).cancelVideoFrameCallback;
      if (rvfcId !== null && typeof cVfc === 'function') {
        cVfc.call(masterVideo, rvfcId);
      }
    };
  }, [masterVideo]);

  if (!masterVideo) {
    return (
      <video
        ref={fallbackVidRef}
        src={fallbackUrl}
        autoPlay
        loop
        muted
        playsInline
        className="w-full h-full object-fill pointer-events-none select-none"
      />
    );
  }

  return (
    <canvas
      ref={canvasRef}
      className="w-full h-full object-fill pointer-events-none select-none block"
    />
  );
};

interface LeftArtworkCanvasProps {
  workspaceWidth?: string;
  mediaByElementId: Map<string, TexImageSource>;
  mediaVersion: number;
  onAddFile: (surfaceId: number, file: File) => void;
}

const CHECKERBOARD_STYLE: React.CSSProperties = {
  backgroundColor: '#f5f5f5',
  backgroundImage:
    'linear-gradient(45deg, #e2e2e2 25%, transparent 25%), linear-gradient(-45deg, #e2e2e2 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #e2e2e2 75%), linear-gradient(-45deg, transparent 75%, #e2e2e2 75%)',
  backgroundSize: '18px 18px',
  backgroundPosition: '0 0, 0 9px, 9px -9px, -9px 0px',
};

export const LeftArtworkCanvas: React.FC<LeftArtworkCanvasProps> = ({
  workspaceWidth,
  mediaByElementId,
  mediaVersion,
  onAddFile,
}) => {
  const isMobile = useIsMobile();
  const cut = useMatchCut();
  const {
    scene,
    activeSurfaceId,
    setActiveSurfaceId,
    selectedElementId,
    setSelectedElementId,
    setLayersViewOpen,
    setSlidersOpen,
    setExportOpen,
    setInfoModalOpen,
    studioLeftView,
    setStudioLeftView,
    updateCanvasElement,
    deleteCanvasElement,
    clearSurfaceElements,
    undo,
    redo,
  } = useAppStore();

  const panelRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const artboardRef = useRef<HTMLDivElement>(null);
  const [dragDepthRef, dragHover, setDragHover] = useFileDragState(false);
  const [justDropped, setJustDropped] = useState(false);
  const [cubeUnavailable, setCubeUnavailable] = useState(false);
  const [snapGuides, setSnapGuides] = useState<SnapGuides>({ vCenter: false, hCenter: false });
  const [rotatingAngle, setRotatingAngle] = useState<number | null>(null);
  const panelSize = useStudioSize(panelRef);

  const activeSurface =
    scene?.surfaces.find((s) => s.id === activeSurfaceId) || scene?.surfaces[0] || null;

  const show3DCube =
    !cubeUnavailable &&
    scene?.geometryMode === 'multi_face_3d' && hasBoxLayout(scene.surfaces) &&
    studioLeftView !== 'flat' &&
    (scene?.surfaces.length ?? 0) > 1;

  // Global keyboard shortcuts: Delete / Backspace, Cmd+Z / Shift+Cmd+Z, Arrow nudge, Esc
  useEffect(() => {
    if (!scene || !activeSurface) return;

    const onKeyDown = (e: KeyboardEvent) => {
      const state = useAppStore.getState();
      if (e.defaultPrevented || state.exportOpen || state.unsavedExitTarget || state.apiModalOpen) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        ((target.tagName === 'INPUT' && (target as HTMLInputElement).type !== 'range') ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable)
      ) {
        return;
      }

      const key = e.key.toLowerCase();
      const mod = e.metaKey || e.ctrlKey;

      // Cmd+Z / Ctrl+Z (Undo) & Shift+Cmd+Z / Ctrl+Shift+Z / Ctrl+Y (Redo)
      if (mod && key === 'z') {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
        return;
      }
      if (mod && key === 'y') {
        e.preventDefault();
        redo();
        return;
      }

      if (!selectedElementId) return;

      // Delete / Backspace removes selected element
      if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        deleteCanvasElement(activeSurface.id, selectedElementId);
        return;
      }

      if (e.key === 'Escape') {
        setSelectedElementId(null);
        return;
      }

      // Arrow keys nudge selected object (1px or 10px with Shift)
      if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
        const el = activeSurface.elements.find((item) => item.id === selectedElementId);
        const box = artboardRef.current?.getBoundingClientRect();
        if (!el || !box) return;
        e.preventDefault();
        const stepPx = e.shiftKey ? 10 : 1;
        const dx =
          e.key === 'ArrowRight'
            ? stepPx / box.width
            : e.key === 'ArrowLeft'
              ? -stepPx / box.width
              : 0;
        const dy =
          e.key === 'ArrowDown'
            ? stepPx / box.height
            : e.key === 'ArrowUp'
              ? -stepPx / box.height
              : 0;
        updateCanvasElement(activeSurface.id, el.id, {
          x: el.x + dx,
          y: el.y + dy,
        });
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    scene,
    activeSurface,
    selectedElementId,
    deleteCanvasElement,
    setSelectedElementId,
    updateCanvasElement,
    undo,
    redo,
  ]);

  if (!scene || !activeSurface) return null;

  const triggerDropFeedback = () => {
    setJustDropped(true);
    window.setTimeout(() => setJustDropped(false), 200);
  };

  const handleFileInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (files?.length) {
      let added = false;
      for (const f of Array.from(files)) {
        if (isImageFile(f) || isVideoFile(f)) {
          onAddFile(activeSurface.id, f);
          added = true;
        }
      }
      if (added) triggerDropFeedback();
    }
    e.target.value = '';
  };

  const handlePanelDragEnter = (e: React.DragEvent) => {
    if (show3DCube) return;
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setDragHover(true);
  };

  const handlePanelDragOver = (e: React.DragEvent) => {
    if (show3DCube) return;
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    if (!dragHover) setDragHover(true);
  };

  const handlePanelDragLeave = (e: React.DragEvent) => {
    if (show3DCube) return;
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setDragHover(false);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    if (show3DCube) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = 0;
    setDragHover(false);
    const files = e.dataTransfer.files;
    if (!files?.length) return;
    let added = false;
    for (const f of Array.from(files)) {
      if (isImageFile(f) || isVideoFile(f)) {
        onAddFile(activeSurface.id, f);
        added = true;
      }
    }
    if (added) triggerDropFeedback();
  };

  /**
   * Unified interactive pointer controller for Move, 8-Handle Resize (rotated-axis aware,
   * proportional corner lock + Shift free-scale + Alt symmetric scale), and Corner Rotation (Shift 15° snap).
   */
  const beginElementInteraction = (
    e: React.PointerEvent,
    el: CanvasElement,
    handle: HandleType
  ) => {
    e.stopPropagation();
    e.preventDefault();
    const box = artboardRef.current?.getBoundingClientRect();
    if (!box) return;

    setSelectedElementId(el.id);
    const gesture = Symbol();

    const startClientX = e.clientX;
    const startClientY = e.clientY;
    const bw = box.width;
    const bh = box.height;

    // Coalesce high-frequency 120-240Hz pointermove events into 1 silky rAF update per display frame!
    let pendingEv: PointerEvent | null = null;
    let moveRaf = 0;

    const applyPointerFrame = () => {
      moveRaf = 0;
      const ev = pendingEv;
      if (!ev) return;
      pendingEv = null;

      const result = transformCanvasElement(el, handle, { x: bw, y: bh },
        { x: startClientX - box.left, y: startClientY - box.top },
        { x: ev.clientX - box.left, y: ev.clientY - box.top }, ev);
      setSnapGuides(result.guides);
      setRotatingAngle(result.angle);
      if (useAppStore.getState().scene?.id === scene.id) updateCanvasElement(activeSurface.id, el.id, result.patch, gesture);
    };

    const activePointerId = e.pointerId;

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      pendingEv = ev;
      if (!moveRaf) {
        moveRaf = requestAnimationFrame(applyPointerFrame);
      }
    };

    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      if (moveRaf) {
        cancelAnimationFrame(moveRaf);
        moveRaf = 0;
      }
      if (pendingEv) {
        applyPointerFrame();
      }
      setSnapGuides({ vCenter: false, hCenter: false });
      setRotatingAngle(null);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const aspect = Math.max(0.25, Math.min(4.0, activeSurface.aspectRatio || 0.53));
  const hasElements = activeSurface.elements.length > 0;

  // High-contrast tactile selection colors derived directly from the mockup's extracted OKLCH palette
  const shades = getSceneControlShades(scene.palette);
  const selectorFill = shades.accentLight;
  const selectorRing = shades.panelDark;

  // Flat and single-face boards share the same fit. Mobile keeps its tabs in the tray toolbar.
  const joined=activeSurface.role==='spread';
  const leftIndex=scene.surfaces.indexOf(activeSurface)-(activeSurface.role==='page-right'?1:0);
  const firstPage=scene.surfaces[leftIndex], secondPage=scene.surfaces[leftIndex+1];
  const pair=firstPage?.role==='page-left' && secondPage?.role==='page-right' &&
    firstPage.placements?.[0].object===secondPage.placements?.[0].object;
  const facing=pair ? (activeSurface===firstPage ? secondPage:firstPage) : undefined;
  const singleFlat = (scene.surfaces.length > 1 || joined) && !show3DCube;
  const { control, selection, space } = designTokens;
  const flatHeaderHeight = singleFlat && !isMobile ? control.icon + selection.rotateOffset + space[2] : 0;
  // The content box already excludes the wordmark, tools and panel padding.
  const maxArtW = isMobile ? panelSize.w : panelSize.w * .93;
  const maxArtH = isMobile ? panelSize.h : Math.min(
    (panelSize.h - space[5]) * .92, panelSize.h - flatHeaderHeight,
  );
  let artW: number;
  let artH: number;
  if (maxArtW / Math.max(1, maxArtH) > aspect) {
    artH = Math.max(48, Math.round(maxArtH));
    artW = Math.max(48, Math.round(artH * aspect));
  } else {
    artW = Math.max(48, Math.round(maxArtW));
    artH = Math.max(48, Math.round(artW / aspect));
  }

  const gutter=isMobile?5:9;
  if(facing){
    artH=Math.floor(Math.min(maxArtH,(maxArtW-gutter)/(aspect+facing.aspectRatio)));
    artW=Math.round(artH*aspect);
  }
  const peerW=facing?Math.round(artH*facing.aspectRatio):0;
  const totalW=artW+(facing?peerW+gutter:0);
  const clearTool = hasElements && (
    <IconButton aria-label="Clear canvas" title="Clear canvas"
      onPointerDown={e => e.stopPropagation()}
      onClick={() => clearSurfaceElements(activeSurface.id)}
      style={{ color: shades.accent, backgroundColor: shades.surfaceMid }}>
      <Icon name="erase" size="compact" />
    </IconButton>
  );

  const downloadFlat = async () => {
    try { triggerBrowserDownload(await exportFlatNet(scene.surfaces, mediaByElementId), `${safeFileName(scene.name)}-flat.png`); }
    catch (e) { notify(e instanceof Error ? e.message : 'Could not export the flat layout.', 'error'); }
  };

  const downloadTool = (
    <button onClick={() => void downloadFlat()} aria-label="Download unfolded PNG"
      style={{ color: shades.accent }} className="btn-tactile ui-tool">
      <Icon name="download" size="compact" />
    </button>
  );
  // A side-by-side phone tray can be just 200px wide. Reserve the entire second
  // row for face tabs and 3D/Flat, keeping actions on either side of the grip.
  const trayInset = 'clamp(0px, 50% - 2 * var(--ui-control-icon) - var(--ui-space-3), var(--ui-layout-mobile-gutter))';

  return (
    <div
      ref={panelRef}
      onDragEnter={handlePanelDragEnter}
      onDragOver={handlePanelDragOver}
      onDragLeave={handlePanelDragLeave}
      onDrop={handleDrop}
      onPointerDown={() => {
        // Clicking anywhere outside an element/handle clears selection & closes open adjustment panels!
        setSelectedElementId(null);
        setLayersViewOpen(false);
        setSlidersOpen(false);
        setExportOpen(false);
        setInfoModalOpen(false);
      }}
      data-art-mode={show3DCube ? 'cube' : singleFlat ? 'flat' : 'single'}
      // Keep artwork at its final size while the desktop mode controls track the moving rail.
      style={{ width: workspaceWidth }}
      className="studio-art max-md:relative w-full h-full shrink-0 flex flex-col items-center justify-center select-none"
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*,video/*,.mov,.mp4,.webm,.m4v"
        multiple
        className="hidden"
        onChange={handleFileInput}
      />

      {isMobile && (
        <div className="absolute top-0 z-30 flex justify-between pointer-events-none"
          style={{ left: trayInset, right: trayInset }}>
          <div className="pointer-events-auto" onPointerDown={e => e.stopPropagation()}>
            {singleFlat && downloadTool}
          </div>
          <div className="pointer-events-auto">{clearTool}</div>
        </div>
      )}

      {/* Pure typographic 3D / Flat switcher matching "Mockup Vision" scale & tint (no pill) */}
      {!cubeUnavailable && hasBoxLayout(scene.surfaces) && scene.geometryMode === 'multi_face_3d' && scene.surfaces.length > 1 && (
        <div
          className={`absolute z-30 flex items-baseline select-none ${
            isMobile ? 'studio-mode gap-[var(--ui-space-4)]' : 'top-[var(--ui-layout-wordmark-top)] right-[var(--ui-layout-wordmark-left)] gap-[var(--ui-space-6)] '
          }`}
          style={{ color: shades.wordmark, top: isMobile ? control.icon : undefined }}
        >
          <button
            onClick={() => setStudioLeftView('auto')}
            className={`font-display font-normal leading-[0.9] tracking-[-0.02em] cursor-pointer ${
              isMobile ? 'ui-type-choice' : 'ui-type-wordmark'
            } ${show3DCube ? 'opacity-100' : 'opacity-35 hover:opacity-70'}`}
          >
            3D
          </button>
          <button
            onClick={() => setStudioLeftView('flat')}
            className={`font-display font-normal leading-[0.9] tracking-[-0.02em] cursor-pointer ${
              isMobile ? 'ui-type-choice' : 'ui-type-wordmark'
            } ${!show3DCube ? 'opacity-100' : 'opacity-35 hover:opacity-70'}`}
          >
            Flat
          </button>
        </div>
      )}

      {show3DCube ? (
        <Proxy3DCanvas
          onUnavailable={() => setCubeUnavailable(true)}
          surfaces={scene.surfaces}
          activeSurfaceId={activeSurfaceId}
          mediaByElementId={mediaByElementId}
          mediaVersion={mediaVersion}
          accentColor={shades.accent}
          mutedColor={shades.wordmark}
          shadowColor={shades.leftBg}
          edgeColor={shades.controlBg}
          onSelectSurface={(id) => setActiveSurfaceId(id)}
          onOpenFile={(id) => { setActiveSurfaceId(id); fileInputRef.current?.click(); }}
          onDropMediaOnSurface={(surfaceId, file) => {
            setActiveSurfaceId(surfaceId);
            onAddFile(surfaceId, file);
          }}
        />
      ) : (
        <div className={isMobile && singleFlat ? "shrink-0" : "relative shrink-0"} data-flat-workspace={singleFlat || undefined} style={{ width: totalW, height: artH + flatHeaderHeight }}>
          {singleFlat && <div className="studio-faces absolute top-0 flex items-center justify-between z-30"
            style={isMobile ? { top: control.icon, right: 'calc(var(--ui-layout-mobile-gutter) + 2 * var(--ui-control-icon))' } : undefined}
            onPointerDown={(e) => e.stopPropagation()}>
            <div role="tablist" aria-label="Mockup faces" className="flex items-center gap-[var(--ui-space-4)]"
              style={isMobile ? { gap: space[2] } : undefined}>
              {scene.surfaces.map((surface) => (
                <button role="tab" aria-selected={surface.id === activeSurface.id} aria-label={`Face ${surface.label} ${surface.role??""}`} title={surface.artworkKey??surface.label}
                  key={surface.id} onClick={() => {
                    setActiveSurfaceId(surface.id);
                    setSelectedElementId(null);
                    setDragHover(false);
                    dragDepthRef.current = 0;
                  }} style={{ color: shades.wordmark }}
                  className={`font-display ui-type-wordmark leading-none tracking-[-0.03em] cursor-pointer ${surface.id === activeSurface.id ? 'opacity-100' : 'opacity-35 hover:opacity-70'}`}>
                  {surface.label}
                </button>
              ))}
            </div>
            {(joined || pair && firstPage.aspectRatio+secondPage.aspectRatio<=4) &&
              <button className="ui-type-caption px-3 py-1 rounded-full cursor-pointer" style={{backgroundColor:shades.surfaceMid,color:shades.accent}}
                onClick={()=>useAppStore.getState().toggleSpread(leftIndex)}>{joined?'Split pages':'Join spread'}</button>}
            {!isMobile && downloadTool}
          </div>}
          {facing && <div className="relative w-full h-0"><button data-artboard-surface={facing.id}
            aria-label={facing.role==='page-left'?'Edit left page':'Edit right page'}
            onClick={()=>{setActiveSurfaceId(facing.id);setSelectedElementId(null);}}
            onDrop={e=>{
              e.preventDefault();e.stopPropagation();setActiveSurfaceId(facing.id);setDragHover(false);dragDepthRef.current=0;
              for(const file of Array.from(e.dataTransfer.files)) if(isImageFile(file)||isVideoFile(file)) onAddFile(facing.id,file);
            }}
            className="absolute overflow-hidden rounded-[var(--ui-radius-canvas)] cursor-pointer ring-1 ring-black/10"
            style={{...CHECKERBOARD_STYLE,left:activeSurface===firstPage?artW+gutter:0,top:flatHeaderHeight,width:peerW,height:artH}}>
            {facing.elements.length?facing.elements.map(el=>{
              const Tag=el.media.kind==='video'?'video':'img';
              return <Tag key={el.id} src={el.media.previewUrl??el.media.objectUrl}
                className="absolute pointer-events-none max-w-none" style={{left:el.x*100+'%',top:el.y*100+'%',
                width:el.width*100+'%',height:el.height*100+'%',opacity:el.opacity,transform:'translate(-50%,-50%) rotate('+el.rotation+'deg)'}}/>;
            }):<span className="ui-type-body text-black/60 bg-white rounded-full px-3 py-2">{facing.role==='page-left'?'Left page':'Right page'}</span>}
          </button></div>}
          {/* Outer wrapper — exact pixel aspect ratio locked + tactile spring lift on drag-over & landing settle on drop */}
          <motion.div
            animate={{
              scale: dragHover ? 1.045 : justDropped ? 0.968 : 1,
              y: dragHover ? -4 : 0,
            }}
            transition={SNAP_MAGNET}
            layoutDependency={activeSurface.id}
            layout
            className={isMobile && singleFlat ? "relative shrink-0" : "absolute shrink-0"}
            style={{
              left: facing && activeSurface===secondPage ? peerW+gutter : 0,
              top: flatHeaderHeight,
              width: artW,
              height: artH,
            }}
          >
            {/* PNG Checkerboard Artboard — `group/artboard` reveals high-contrast clear button only on hover INSIDE */}
            <div
              ref={artboardRef}
              data-artboard-surface={activeSurface.id}
              onPointerDown={(e) => {
                if (e.target === e.currentTarget) {
                  setSelectedElementId(null);
                  setSlidersOpen(false);
                  setExportOpen(false);
                  setInfoModalOpen(false);
                }
              }}
              onClick={(e) => {
                if (!hasElements && e.target === e.currentTarget) {
                  fileInputRef.current?.click();
                }
              }}
              onDoubleClick={(e) => {
                if (e.target === e.currentTarget) {
                  fileInputRef.current?.click();
                }
              }}
              style={{
                ...CHECKERBOARD_STYLE,
                boxShadow: dragHover
                  ? `0 0 0 3px ${shades.accentLight}, 0 28px 72px rgba(0,0,0,0.46)`
                  : '0 4px 34px rgba(0,0,0,0.22)',
              }}
              className={`group/artboard relative w-full h-full rounded-[var(--ui-radius-canvas)] overflow-hidden ${
                !hasElements ? 'cursor-pointer' : 'cursor-default'
              } ${dragHover ? '' : 'ring-1 ring-black/10'}`}
            >
              {dragHover && (
                <div className="pointer-events-none absolute inset-0 z-40 flex items-center justify-center">
                  {/* Full-bleed edge-to-edge scene-tinted wash showing image will fill 100% of space */}
                  <div
                    className="absolute inset-0 opacity-24"
                    style={{ backgroundColor: shades.accentLight }}
                  />
                  <div
                    className="absolute inset-[10px] rounded-[13px] border-2 border-dashed"
                    style={{ borderColor: shades.panelDark }}
                  />
                  {/* 4 Tactile Corner Framing Brackets */}
                  <span
                    style={{ borderColor: shades.accentLight }}
                    className="absolute top-3.5 left-3.5 w-5 h-5 border-t-[3px] border-l-[3px] rounded-tl-[6px]"
                  />
                  <span
                    style={{ borderColor: shades.accentLight }}
                    className="absolute top-3.5 right-3.5 w-5 h-5 border-t-[3px] border-r-[3px] rounded-tr-[6px]"
                  />
                  <span
                    style={{ borderColor: shades.accentLight }}
                    className="absolute bottom-3.5 left-3.5 w-5 h-5 border-b-[3px] border-l-[3px] rounded-bl-[6px]"
                  />
                  <span
                    style={{ borderColor: shades.accentLight }}
                    className="absolute bottom-3.5 right-3.5 w-5 h-5 border-b-[3px] border-r-[3px] rounded-br-[6px]"
                  />
                  <motion.div
                    {...cut.label}
                    style={{
                      backgroundColor: shades.panelDark,
                      color: shades.accentLight,
                      borderColor: shades.accentLight,
                    }}
                    className="relative px-[var(--ui-space-4)]  py-[var(--ui-space-2)]  rounded-full border ui-type-body font-ui font-medium tracking-[-0.01em] shadow-[0_12px_32px_rgba(0,0,0,0.4)]"
                  >
                    Drop to fill
                  </motion.div>
                </div>
              )}
              {/* The phone tray has its own clear tool, outside the artwork. */}
              {!isMobile && hasElements && (
                <button
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    clearSurfaceElements(activeSurface.id);
                  }}
                  title="Clear canvas"
                  aria-label="Clear canvas"
                  style={{
                    backgroundColor: selectorFill,
                    color: selectorRing,
                    borderColor: selectorRing,
                  }}
                  className="btn-tactile hit-target-44 absolute top-3 right-3 z-30 w-8 h-8 rounded-full border-2 flex items-center justify-center shadow-[0_4px_14px_rgba(0,0,0,0.34)] cursor-pointer invisible scale-95 group-hover/artboard:visible group-hover/artboard:scale-100 pointer-coarse:visible pointer-coarse:scale-100"
                >
                  <Icon name="erase" size="compact" />
                </button>
              )}
              {/* Clipped Media Objects inside Artboard */}
              {activeSurface.elements.map((el) => (
                <div
                  key={el.id}
                  onPointerDown={(e) => beginElementInteraction(e, el, 'move')}
                  style={{
                    left: `${el.x * 100}%`,
                    top: `${el.y * 100}%`,
                    width: `${el.width * 100}%`,
                    height: `${el.height * 100}%`,
                    transform: `translate(-50%, -50%) rotate(${el.rotation}deg)`,
                    opacity: el.opacity,
                  }}
                  className="absolute cursor-move select-none"
                >
                  {el.media.kind === 'image' ? (
                    <img
                      src={el.media.previewUrl || el.media.objectUrl}
                      alt={el.media.name}
                      decoding="sync"
                      draggable={false}
                      className="w-full h-full object-fill pointer-events-none select-none will-change-transform"
                    />
                  ) : (
                    <VideoLayerMirror
                      source={mediaByElementId.get(el.id)}
                      fallbackUrl={el.media.objectUrl}
                    />
                  )}
                </div>
              ))}

              {/* Magnetic Alignment Snap Guides tinted to extracted scene shade */}
              {snapGuides.vCenter && (
                <div
                  className="pointer-events-none absolute inset-y-0 left-1/2 w-[1.5px] z-20"
                  style={{ backgroundColor: selectorFill, boxShadow: '0 0 0 0.5px rgba(0,0,0,0.28)' }}
                />
              )}
              {snapGuides.hCenter && (
                <div
                  className="pointer-events-none absolute inset-x-0 top-1/2 h-[1.5px] z-20"
                  style={{ backgroundColor: selectorFill, boxShadow: '0 0 0 0.5px rgba(0,0,0,0.28)' }}
                />
              )}
              {snapGuides.vEdge !== undefined && (
                <div
                  className="pointer-events-none absolute inset-y-0 w-[1.5px] z-20"
                  style={{
                    left: `${snapGuides.vEdge * 100}%`,
                    backgroundColor: selectorFill,
                    boxShadow: '0 0 0 0.5px rgba(0,0,0,0.28)',
                  }}
                />
              )}
              {snapGuides.hEdge !== undefined && (
                <div
                  className="pointer-events-none absolute inset-x-0 h-[1.5px] z-20"
                  style={{
                    top: `${snapGuides.hEdge * 100}%`,
                    backgroundColor: selectorFill,
                    boxShadow: '0 0 0 0.5px rgba(0,0,0,0.28)',
                  }}
                />
              )}

              {/* Cylindrical front-arc wrap guides */}
              {scene.geometryMode === 'cylindrical' && (
                <div className="pointer-events-none absolute inset-0">
                  <div className="absolute inset-y-0 left-[18%] border-l border-dashed border-black/20" />
                  <div className="absolute inset-y-0 right-[18%] border-r border-dashed border-black/20" />
                </div>
              )}
            </div>

            {/* UNCLIPPED TACTILE SELECTION FRAME (scene-extracted shade) + BIG CORNER CIRCLES + ROTATE HANDLE */}
            {activeSurface.elements.map((el) => {
              if (el.id !== selectedElementId) return null;
              return (
                <div
                  key={`sel-${el.id}`}
                  data-selection-2d
                  style={{
                    left: `${el.x * 100}%`,
                    top: `${el.y * 100}%`,
                    width: `${el.width * 100}%`,
                    height: `${el.height * 100}%`,
                    transform: `translate(-50%, -50%) rotate(${el.rotation}deg)`,
                  }}
                  className="pointer-events-none absolute z-30"
                >
                  {/* Scene-tinted high-contrast selection border (crisp over both dark leftBg & white artwork) */}
                  <div
                    className="absolute inset-0 rounded-[2px]"
                    style={{
                      border: `1.5px solid ${selectorFill}`,
                      boxShadow: `0 0 0 1px rgba(0,0,0,0.26), inset 0 0 0 1px rgba(0,0,0,0.14)`,
                    }}
                  />

                  {/* Dedicated Top-Center Tactile Rotate Stem + Circular Rotate Handle */}
                  <div className="absolute -top-[var(--ui-selection-rotate-offset)] left-1/2 -translate-x-1/2 flex flex-col items-center">
                    <div
                      data-canvas-handle="rotate"
                      onPointerDown={(e) => beginElementInteraction(e, el, 'rotate')}
                      title="Drag to rotate (Shift for 15° steps)"
                      style={{
                        backgroundColor: selectorFill,
                        borderColor: selectorRing,
                        color: selectorRing,
                      }}
                      className="pointer-events-auto w-[var(--ui-selection-rotate)] h-[var(--ui-selection-rotate)] rounded-full border-2 shadow-[0_3px_12px_rgba(0,0,0,0.38)] flex items-center justify-center cursor-grab active:cursor-grabbing hover:scale-115 active:scale-105 transition-transform duration-100"
                    >
                      <Icon name="rotate" size="compact" />
                    </div>
                    <div
                      className="w-[1.5px] h-[14px]"
                      style={{
                        backgroundColor: selectorFill,
                        boxShadow: '0 0 0 0.5px rgba(0,0,0,0.26)',
                      }}
                    />
                  </div>

                  {/* 4 Invisible outer corner rotation hitzones (bonus quick-rotate near corners) */}
                  {(
                    [
                      ['-top-7 -left-7'],
                      ['-top-7 -right-7'],
                      ['-bottom-7 -left-7'],
                      ['-bottom-7 -right-7'],
                    ] as const
                  ).map(([pos], i) => (
                    <div
                      key={`rot-${i}`}
                      onPointerDown={(e) => beginElementInteraction(e, el, 'rotate')}
                      className={`pointer-events-auto absolute w-5 h-5 ${pos} cursor-crosshair`}
                      title="Drag to rotate (Shift for 15° steps)"
                    />
                  ))}

                  {/* 4 Tactile Edge Resize Handles (n, s, e, w) */}
                  <div
                    data-canvas-handle="n"
                    onPointerDown={(e) => beginElementInteraction(e, el, 'n')}
                    className="pointer-events-auto group absolute -top-2.5 left-4 right-4 h-5 cursor-ns-resize flex items-center justify-center"
                  >
                    <div
                      style={{ backgroundColor: selectorFill, borderColor: selectorRing }}
                      className="w-[var(--ui-selection-edge-length)] h-[var(--ui-selection-edge-width)] rounded-full border-[1.75px] shadow-[0_2px_8px_rgba(0,0,0,0.34)] group-hover:scale-115 transition-transform duration-100"
                    />
                  </div>
                  <div
                    data-canvas-handle="s"
                    onPointerDown={(e) => beginElementInteraction(e, el, 's')}
                    className="pointer-events-auto group absolute -bottom-2.5 left-4 right-4 h-5 cursor-ns-resize flex items-center justify-center"
                  >
                    <div
                      style={{ backgroundColor: selectorFill, borderColor: selectorRing }}
                      className="w-[var(--ui-selection-edge-length)] h-[var(--ui-selection-edge-width)] rounded-full border-[1.75px] shadow-[0_2px_8px_rgba(0,0,0,0.34)] group-hover:scale-115 transition-transform duration-100"
                    />
                  </div>
                  <div
                    data-canvas-handle="w"
                    onPointerDown={(e) => beginElementInteraction(e, el, 'w')}
                    className="pointer-events-auto group absolute top-4 bottom-4 -left-2.5 w-5 cursor-ew-resize flex items-center justify-center"
                  >
                    <div
                      style={{ backgroundColor: selectorFill, borderColor: selectorRing }}
                      className="h-[var(--ui-selection-edge-length)] w-[var(--ui-selection-edge-width)] rounded-full border-[1.75px] shadow-[0_2px_8px_rgba(0,0,0,0.34)] group-hover:scale-115 transition-transform duration-100"
                    />
                  </div>
                  <div
                    data-canvas-handle="e"
                    onPointerDown={(e) => beginElementInteraction(e, el, 'e')}
                    className="pointer-events-auto group absolute top-4 bottom-4 -right-2.5 w-5 cursor-ew-resize flex items-center justify-center"
                  >
                    <div
                      style={{ backgroundColor: selectorFill, borderColor: selectorRing }}
                      className="h-[var(--ui-selection-edge-length)] w-[var(--ui-selection-edge-width)] rounded-full border-[1.75px] shadow-[0_2px_8px_rgba(0,0,0,0.34)] group-hover:scale-115 transition-transform duration-100"
                    />
                  </div>

                  {/* 4 Simple, Larger, Tactile Circular Corner Handles (nw, ne, sw, se) with generous hit area */}
                  {(
                    [
                      ['nw', '-top-[14px] -left-[14px] cursor-nwse-resize'],
                      ['ne', '-top-[14px] -right-[14px] cursor-nesw-resize'],
                      ['sw', '-bottom-[14px] -left-[14px] cursor-nesw-resize'],
                      ['se', '-bottom-[14px] -right-[14px] cursor-nwse-resize'],
                    ] as const
                  ).map(([h, cls]) => (
                    <div
                      key={h}
                      data-canvas-handle={h}
                      onPointerDown={(e) => beginElementInteraction(e, el, h)}
                      className={`pointer-events-auto group absolute w-[var(--ui-selection-hit)] h-[var(--ui-selection-hit)] flex items-center justify-center ${cls}`}
                    >
                      <div
                        style={{ backgroundColor: selectorFill, borderColor: selectorRing }}
                        className="w-[var(--ui-selection-corner)] h-[var(--ui-selection-corner)] rounded-full border-2 shadow-[0_3px_10px_rgba(0,0,0,0.38)] group-hover:scale-125 group-active:scale-110 transition-transform duration-100"
                      />
                    </div>
                  ))}

                  {/* Live rotation degree readout tinted to scene palette */}
                  {rotatingAngle !== null && (
                    <div
                      style={{
                        transform: `rotate(${-el.rotation}deg)`,
                        backgroundColor: selectorRing,
                        color: selectorFill,
                        borderColor: selectorFill,
                      }}
                      className="absolute -top-[74px] left-1/2 -translate-x-1/2 px-2.5 py-0.5 rounded-full border ui-type-caption font-ui tabular-nums-strict shadow-lg"
                    >
                      {rotatingAngle}°
                    </div>
                  )}
                </div>
              );
            })}
          </motion.div>
        </div>
      )}
    </div>
  );
};
