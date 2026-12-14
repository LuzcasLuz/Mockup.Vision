import { useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { artworkAt, transformCanvasElement, type ElementHandle, type SnapGuides } from '../engine/canvasInteraction';
import { artworkProjection, photoView } from '../engine/mockupProjection';
import type { MockupGpuRenderer } from '../engine/gpu/MockupRenderer';
import { useAppStore } from '../store/useAppStore';
import type { CanvasElement, MockupScene, MockupSurface } from '../types/mockup';

type PointEvent = { clientX: number; clientY: number };
type Target = { placement: number; surface: MockupSurface; element: CanvasElement };

export function useMockupArtwork(
  canvasRef: RefObject<HTMLCanvasElement | null>, rendererRef: RefObject<MockupGpuRenderer | null>,
  scene: MockupScene | null, enabled: boolean, width: number, height: number, rect: number[],
) {
  const activeId = useAppStore(s => s.activeSurfaceId);
  const selectedId = useAppStore(s => s.selectedElementId);
  // Keep the photo clean when the selection originated in the side editor.
  const [local, setLocal] = useState<{ scene: string; surface: number; element: string } | null>(null);
  const [picked, setPicked] = useState<{ scene: string; index: number; surface:number }>();
  const placementIndex = picked && picked.scene === scene?.id && picked.surface===activeId ? picked.index : 0;
  const [guides, setGuides] = useState<SnapGuides>();
  const endDrag = useRef<(() => void) | null>(null);
  const view = photoView(width, height, rect, scene?.compositing.filmStrength ?? 0);
  const surface = enabled && scene && local?.scene === scene.id && local.surface === activeId && local.element === selectedId
    ? scene.surfaces.find(s => s.id === activeId) : undefined;
  const element = surface?.elements.find(el => el.id === selectedId);
  const projection = scene && surface && element ? artworkProjection(scene, surface, view, placementIndex) : null;
  const editing = !!projection;

  function pickFace(event: PointEvent) {
    const box = canvasRef.current?.getBoundingClientRect(), renderer = rendererRef.current;
    if (!scene || !box?.width || !box.height || !renderer) return;
    const x = (event.clientX - box.left) / box.width, y = (event.clientY - box.top) / box.height;
    if (x < 0 || x > 1 || y < 0 || y > 1) return;
    const p = view.toMaster(x * width, y * height);
    const surface = scene.surfaces[renderer.previewSurfaceIndex(p.x, p.y, scene)];
    if (!surface) return;
    const placement = surface.placements ? renderer.previewPlacementIndex(p.x, p.y) - scene.surfaces.slice(0,scene.surfaces.indexOf(surface)).reduce((n,s)=>n+(s.placements?.length??0),0) : 0;
    if (surface.placements && !surface.placements[placement]) return;
    return { surface, p, placement };
  }

  function pickArtwork(event: PointEvent): Target | undefined {
    if (!enabled || !scene) return;
    const hit = pickFace(event);
    if (!hit?.surface.elements.length) return;
    const plane = artworkProjection(scene, hit.surface, view, hit.placement);
    const uv = plane.toUV(hit.p);
    if (uv.x < 0 || uv.x > 1 || uv.y < 0 || uv.y > 1) return;
    const element = artworkAt(hit.surface.elements, plane.aspect, uv.x, uv.y);
    if (element) return { surface: hit.surface, element, placement: hit.placement };
  }

  useLayoutEffect(() => {
    if (!editing) {
      endDrag.current?.();
      if (local) setLocal(null);
      return;
    }
    const outside = (event: PointerEvent) => {
      const target = event.target;
      if (target === canvasRef.current || (target instanceof Element && target.closest('[data-selection-mockup]'))) return;
      setLocal(null);
      useAppStore.getState().setSelectedElementId(null);
    };
    document.addEventListener('pointerdown', outside, true);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      endDrag.current?.();
    };
  }, [editing, canvasRef]);

  // The left editor owns the other shortcuts. Nudge in the projected board's pixel units,
  // including when the flat artboard is unmounted in 3D mode.
  useLayoutEffect(() => {
    if (!projection || !surface || !element) return;
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key) ||
          (e.target instanceof Element && e.target.closest('input,textarea,select,[contenteditable=true]'))) return;
      e.preventDefault();
      e.stopPropagation();
      if (endDrag.current) return;
      const size = projection.boardSize(), step = e.shiftKey ? 10 : 1;
      const store = useAppStore.getState();
      store.updateCanvasElement(surface.id, element.id, {
        x: element.x + (e.key === 'ArrowRight' ? step : e.key === 'ArrowLeft' ? -step : 0) / size.x,
        y: element.y + (e.key === 'ArrowDown' ? step : e.key === 'ArrowUp' ? -step : 0) / size.y,
      });
    };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, [projection, surface, element]);

  function select(target?: Target) {
    if (!scene || !target) return;
    const { surface, element } = target;
    const store = useAppStore.getState();
    if (store.activeSurfaceId !== surface.id) store.setActiveSurfaceId(surface.id);
    store.setSelectedElementId(element.id);
    setPicked({ scene: scene.id, index: target.placement, surface:target.surface.id });
    setLocal({ scene: scene.id, surface: surface.id, element: element.id });
  }

  function start(event: ReactPointerEvent, handle: ElementHandle, target?: Target) {
    const canvas = canvasRef.current;
    if (!target || !canvas || !scene || !enabled || !event.isPrimary || event.button !== 0 || endDrag.current) return;
    const { surface, element } = target;
    const plane = artworkProjection(scene, surface, view, target.placement), size = plane.boardSize();
    const box = canvas.getBoundingClientRect();
    const point = (e: PointEvent) => {
      const uv = plane.toUV(view.toMaster((e.clientX - box.left) * width / box.width, (e.clientY - box.top) * height / box.height));
      return { x: uv.x * size.x, y: uv.y * size.y };
    };
    const initial = point(event);
    const { clientX, clientY, pointerId } = event;
    event.preventDefault();
    event.stopPropagation();
    const store = useAppStore.getState();
    select(target);

    const gesture = Symbol();
    let moved = false, frame = 0;
    const controller = new AbortController(), { signal } = controller;
    const commit = (e: PointerEvent) => {
      frame = 0;
      if (!moved && Math.hypot(e.clientX - clientX, e.clientY - clientY) < 3) return;
      const result = transformCanvasElement(element, handle, size, initial, point(e), e);
      if (!Object.values(result.patch).every(Number.isFinite)) return;
      setGuides(result.guides);
      if (!moved) {
        if ((Object.keys(result.patch) as (keyof CanvasElement)[]).every(key => result.patch[key] === element[key])) return;
        moved = true;
      }
      store.updateCanvasElement(surface.id, element.id, result.patch, gesture);
    };
    const finish = () => {
      controller.abort();
      cancelAnimationFrame(frame);
      endDrag.current = null;
      if (canvas.hasPointerCapture(pointerId)) canvas.releasePointerCapture(pointerId);
      canvas.style.cursor = '';
      setGuides(undefined);
    };
    endDrag.current = finish;
    canvas.setPointerCapture(pointerId);
    canvas.style.cursor = 'grabbing';
    canvas.addEventListener('pointermove', e => {
      if (e.pointerId !== pointerId) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => commit(e));
    }, { signal });
    canvas.addEventListener('pointerup', e => {
      if (e.pointerId !== pointerId) return;
      cancelAnimationFrame(frame);
      commit(e);
      finish();
    }, { signal });
    const cancel = (e: PointerEvent) => { if (e.pointerId === pointerId) finish(); };
    canvas.addEventListener('pointercancel', cancel, { signal });
    canvas.addEventListener('lostpointercapture', cancel, { signal });
    window.addEventListener('blur', finish, { signal });
  }

  return {
    editing,
    selection: projection && surface && element ? { projection, element, guides } : null,
    startHandle: (e: ReactPointerEvent, handle: ElementHandle) => start(e, handle, surface && element ? { surface, element, placement: placementIndex } : undefined),
    onClick: (e: PointEvent) => select(pickArtwork(e)),
    onPointerDown: (e: ReactPointerEvent) => start(e, 'move', pickArtwork(e)),
    onPointerMove: (e: ReactPointerEvent<HTMLCanvasElement>) => {
      if (!enabled || endDrag.current || e.pointerType === 'touch') return;
      e.currentTarget.style.cursor = pickArtwork(e) ? 'grab' : '';
    },
    pickFace,
    toFrame: view.toFrame,
    placementIndex,
    pickPlacement: (e: PointEvent) => {
      const hit = pickFace(e);
      if (scene && hit?.surface.placements) {
        if(hit.surface.id!==activeId) useAppStore.getState().setActiveSurfaceId(hit.surface.id);
        setPicked({ scene: scene.id, index: hit.placement, surface:hit.surface.id });
      }
    },
  };
}
