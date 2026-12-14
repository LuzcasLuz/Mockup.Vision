import { pageLayout } from '../engine/flatNet';
import { create } from 'zustand';
import { notify } from './useNotificationStore';
import { sceneUrls, shareArtwork } from '../engine/project';
import {
  loadLocalApiKey,
  saveLocalApiKey,
  cacheLastProject,
  cacheLastSelectionSession,
  type CachedSelectionSession,
} from '../engine/storage';
import { wasmEngine } from '../engine/wasm/client';
import {
  type AppStage,
  type AspectRatioOption,
  type CanvasElement,
  type CompositingSettings,
  type CropState,
  type MockupScene,
  type MockupProject,
  type ReferenceImage,
  type Point2D,
  type ProgressInfo,
  type ProgressFrame,
  type SurfaceTransform,
  TARGET_RESOLUTIONS,
  type TargetResolution,
  type VariationTile,
} from '../types/mockup';

export type ExportTab = 'image' | 'video' | 'mockup' | 'psd';
export type StudioLeftView = 'auto' | 'flat' | '3d';

interface PendingLoadFile {
  file: File;
  imageCount?: number;
  files?: File[];
  geometryMode?: MockupScene['geometryMode'];
  kind: 'mockup' | 'image';
  previewUrls: string[];
  title: string;
}

// Scene edits are immutable. Keep references to the whole project so restoring a
// shared artwork edit also restores its exact mapping on every other photograph.
interface HistoryEntry {
  scenes: MockupScene[];
  sceneId: string;
  surfaceId: number;
  elementId: string | null;
  revision: symbol;
}
const MAX_HISTORY = 60;
const RENAME = Symbol('rename');
// Inspection is transient. Restore the composite in the same update that dismisses Layers.
const closedLayers = { layersViewOpen: false, debugView: 0 };
let pinRequest = 0;

// Only screens that can be revisited belong in the path. A running job stays
// on its input step until it succeeds, so Forward can never restart a request.
function visit(s: AppState, stage: AppStage, path?: AppStage[]) {
  let stagePath = path ?? s.stagePath;
  if (!path && stage !== 'generating_previews' && stage !== 'processing_final' && stage !== stagePath.at(-1)) {
    const index = stagePath.indexOf(stage);
    stagePath = index < 0 ? [...stagePath, stage] : stagePath.slice(0, index + 1);
  }
  // Keep previews alive for Forward, but release them when a new branch replaces it.
  const newBranch = !path && stagePath.length > s.stagePath.length;
  return {
    stage, stagePath, previousStage: s.stage, apiModalOpen: false, progressFrame: undefined,
    pendingLoad: newBranch && !stagePath.includes('load') ? null : s.pendingLoad,
  };
}

function snapshot(s: AppState): HistoryEntry {
  return {
    scenes: s.scenes, sceneId: s.scene!.id, surfaceId: s.activeSurfaceId,
    elementId: s.selectedElementId, revision: s.editRevision,
  };
}

// A gesture token belongs to a single drag or wheel burst. Taking the snapshot
// on the first *change* keeps clicks and clamped controls out of the history.
function recordEdit(s: AppState, gesture?: symbol) {
  if (gesture && gesture === s.editGesture) return { hasUnsavedChanges: true };
  return {
    editGesture: gesture,
    editRevision: Symbol(),
    previewOnly: false,
    hasUnsavedChanges: true,
    historyPast: [...s.historyPast, snapshot(s)].slice(-MAX_HISTORY),
    historyFuture: [],
  };
}

function moveHistory(s: AppState, redo: boolean): Partial<AppState> {
  const from = redo ? s.historyFuture : s.historyPast;
  const entry = from.at(-1);
  if (!s.scene || !entry) return s;
  const target = entry.scenes.find(scene => scene.id === entry.sceneId)!;
  const samePhoto = target.id === s.scene.id;
  // Crop mode is transient. Undo after confirming a crop should stay in preview.
  const cropActive = samePhoto && s.scene.crop.active && !target.transparentBg;
  const scenes = entry.scenes.map(photo => {
    const active = photo === target && cropActive;
    return photo.crop.active === active ? photo : { ...photo, crop: { ...photo.crop, active } };
  });
  const scene = scenes[entry.scenes.indexOf(target)];
  const surface = scene.surfaces.find(item => item.id === entry.surfaceId) ?? scene.surfaces[0];
  const back = snapshot(s);
  // Navigation isn't an edit. Redo should focus the edited photograph even
  // when Undo was pressed from a different photo in the gallery.
  if (!samePhoto && s.scenes.some(photo => photo.id === target.id)) {
    back.sceneId = target.id;
    back.surfaceId = entry.surfaceId;
    back.elementId = entry.elementId;
  }
  return {
    scene, scenes, activeSurfaceId: surface?.id ?? 1,
    selectedElementId: surface?.elements.some(el => el.id === entry.elementId) ? entry.elementId : null,
    editPinsMode: samePhoto && s.editPinsMode,
    ...closedLayers,
    editGesture: undefined, editRevision: entry.revision,
    hasUnsavedChanges: entry.revision !== s.savedRevision,
    historyPast: redo ? [...s.historyPast, back] : from.slice(0, -1),
    historyFuture: redo ? from.slice(0, -1) : [...s.historyFuture, back],
  };
}

interface AppState {
  stage: AppStage;
  stagePath: AppStage[];
  previousStage: AppStage;
  apiKey: string;
  apiModalOpen: boolean;

  // Create flow
  aspectRatio: AspectRatioOption;
  targetResolution: TargetResolution;
  referenceImages: ReferenceImage[];
  variationStrength: number;
  variations: VariationTile[];
  selectedVariationIds: number[];

  // Load flow
  pendingLoad: PendingLoadFile | null;

  // Progress & Error
  progress: ProgressInfo;
  progressFrame?: ProgressFrame;
  errorMessage: string | null;

  // Studio
  projectRevision: number;
  previewOnly: boolean;
  scene: MockupScene | null;
  scenes: MockupScene[];
  activeSurfaceId: number;
  selectedElementId: string | null;
  studioLeftView: StudioLeftView;
  editPinsMode: boolean;
  debugView: number; // 0=normal, 1=mask, 2=whitePlate, 3=reflection, 4=uvGrid
  layersViewOpen: boolean;
  slidersOpen: boolean;
  exportOpen: boolean;
  exportTab: ExportTab;
  infoModalOpen: boolean;
  hasUnsavedChanges: boolean;
  unsavedExitTarget: AppStage | 'window_close' | MockupProject | null;

  // Ephemeral identities stay out of the saved project and GPU lifecycle.
  editRevision: symbol;
  savedRevision: symbol | null;
  editGesture?: symbol;
  historyPast: HistoryEntry[];
  historyFuture: HistoryEntry[];

  // Actions
  setStage: (stage: AppStage, opts?: { keepError?: boolean; force?: boolean; path?: AppStage[] }) => void;
  goBack: () => void;
  markSceneSaved: () => void;
  requestUnsavedWindowClosePrompt: () => void;
  cancelUnsavedExit: () => void;
  confirmLeaveWithoutSaving: () => void;
  setApiKey: (key: string) => void;
  setApiModalOpen: (open: boolean) => void;

  setAspectRatio: (ratio: AspectRatioOption) => void;
  setTargetResolution: (res: TargetResolution) => void;
  setReferenceImages: (refs: ReferenceImage[]) => void;
  setVariationStrength: (strength: number) => void;

  setVariations: (tiles: VariationTile[]) => void;
  toggleVariation: (id: number) => void;
  restoreSelectionSession: (session: CachedSelectionSession) => void;

  setPendingLoad: (item: PendingLoadFile | null) => void;
  setProgress: (info: ProgressInfo) => void;
  setErrorMessage: (msg: string | null) => void;

  openSceneInStudio: (scene: MockupScene, opts?: { markUnsaved?: boolean }) => void;
  requestOpenProject: (project: MockupProject) => void;
  openProjectInStudio: (project: MockupProject, opts?: { markUnsaved?: boolean; previewOnly?: boolean }) => void;
  selectScene: (id: string) => void;
  deleteScene: (id: string) => void;
  setActiveSurfaceId: (id: number) => void;
  setSelectedElementId: (id: string | null) => void;
  setStudioLeftView: (mode: StudioLeftView) => void;
  setEditPinsMode: (active: boolean) => void;
  setDebugView: (mode: number) => void;
  setLayersViewOpen: (open: boolean) => void;
  setSlidersOpen: (open: boolean) => void;
  setExportOpen: (open: boolean) => void;
  setExportTab: (tab: ExportTab) => void;
  setInfoModalOpen: (open: boolean) => void;
  setSceneDepthMap: (depth: {
    depthBlob: Blob;
    depthUrl: string;
    depthSource: 'nano_banana_3' | 'estimated';
  }) => void;

  // Canvas Object & History actions
  addCanvasElement: (surfaceId: number, element: CanvasElement) => void;
  updateCanvasElement: (
    surfaceId: number,
    elementId: string,
    patch: Partial<Omit<CanvasElement, 'id' | 'media'>>,
    gesture?: symbol
  ) => void;
  deleteCanvasElement: (surfaceId: number, elementId: string) => void;
  clearSurfaceElements: (surfaceId: number) => void;
  undo: () => void;
  redo: () => void;

  updateSurfaceTransform: (surfaceId: number, patch: Partial<SurfaceTransform>) => void;
  updateSurfaceCorners: (
    surfaceId: number,
    corners: [Point2D, Point2D, Point2D, Point2D],
    placementIndex?: number,
    gesture?: symbol
  ) => Promise<void>;
  updateCompositing: (patch: Partial<CompositingSettings>, gesture?: symbol, board?:number) => void;
  updateCrop: (patch: Partial<CropState>, gesture?: symbol) => void;
  setTransparentBg: (transparentBg: boolean) => void;
  setSceneObjectCutout: (cutout: {
    objectMaskBlob: Blob;
    objectMaskUrl: string;
    objectBbox: [number, number, number, number];
  }) => void;
  toggleSpread:(at:number)=>void;
  replaceMappedScene:(previous:MockupScene,next:MockupScene)=>void;
  setSceneName: (name: string) => void;
}

export const useAppStore = create<AppState>((set, get) => ({
  stage: 'initial_load',
  stagePath: ['home'],
  previousStage: 'home',
  apiKey: loadLocalApiKey(),
  apiModalOpen: false,

  aspectRatio: '4:3',
  targetResolution: '4K',
  referenceImages: [],
  variationStrength: 0.55,
  variations: [],
  selectedVariationIds: [],

  pendingLoad: null,

  progress: { percent: 0, label: 'Creating multiple previews' },
  errorMessage: null,

  projectRevision: 0,
  previewOnly: false,
  scene: null,
  scenes: [],
  activeSurfaceId: 1,
  selectedElementId: null,
  studioLeftView: 'auto',
  editPinsMode: false,
  ...closedLayers,
  slidersOpen: false,
  exportOpen: false,
  exportTab: 'mockup',
  infoModalOpen: false,
  hasUnsavedChanges: false,
  unsavedExitTarget: null,

  editRevision: Symbol(),
  savedRevision: null,
  historyPast: [],
  historyFuture: [],

  setStage: (stage, opts) =>
    set((s) => {
      if (s.stage === 'studio' && stage !== 'studio' && s.scene && s.hasUnsavedChanges && !opts?.force) {
        return {
          unsavedExitTarget: stage,
          slidersOpen: false,
          exportOpen: false,
          infoModalOpen: false,
          ...closedLayers,
        };
      }
      return {
        ...visit(s, stage, opts?.path),
        ...(s.stage === 'studio' && stage !== 'studio' && {
          ...closedLayers, slidersOpen: false, exportOpen: false, infoModalOpen: false,
          editPinsMode: false, selectedElementId: null, hasUnsavedChanges: false,
        }),
        ...(stage === 'studio' && { hasUnsavedChanges: s.editRevision !== s.savedRevision }),
        unsavedExitTarget: null,
        errorMessage: opts?.keepError ? s.errorMessage : null,
      };
    }),

  goBack: () => {
    const { stage, stagePath, setStage } = get();
    const current = stagePath.at(-1);
    setStage((stage === current ? stagePath.at(-2) : current) ?? 'home');
  },

  markSceneSaved: () => set(s => ({
    hasUnsavedChanges: false, savedRevision: s.editRevision, editGesture: undefined,
  })),

  requestUnsavedWindowClosePrompt: () =>
    set((s) => {
      if (s.stage !== 'studio' || !s.scene || !s.hasUnsavedChanges || s.unsavedExitTarget) {
        return s;
      }
      return {
        unsavedExitTarget: 'window_close',
        slidersOpen: false,
        exportOpen: false,
        infoModalOpen: false,
        ...closedLayers,
      };
    }),

  cancelUnsavedExit: () => set(s => ({
    unsavedExitTarget: null,
    pendingLoad: s.stagePath.includes('load') ? s.pendingLoad : null,
  })),

  confirmLeaveWithoutSaving: () => {
    const target = get().unsavedExitTarget ?? 'home';
    if (typeof target === 'object') {
      get().openProjectInStudio(target);
      return;
    }
    if (target === 'window_close') {
      set({
        hasUnsavedChanges: false,
        unsavedExitTarget: null,
      });
      return;
    }
    get().setStage(target, { force: true });
  },

  setApiKey: (key) => {
    saveLocalApiKey(key);
    set({ apiKey: key.trim() });
  },

  setApiModalOpen: (open) => set({ apiModalOpen: open }),
  setAspectRatio: (aspectRatio) => set({ aspectRatio }),
  setTargetResolution: (targetResolution) => set({ targetResolution }),
  setReferenceImages: (referenceImages) => set({ referenceImages: referenceImages.slice(0, 6) }),
  setVariationStrength: (variationStrength) => set({ variationStrength }),

  setVariations: (variations) => {
    set({
      variations,
      selectedVariationIds: [],
    });
    if (variations.length > 0) {
      const { aspectRatio, targetResolution } = get();
      void cacheLastSelectionSession({
        aspectRatio,
        targetResolution,
        selectedVariationIds: [],
        tiles: variations.map((t) => ({
          id: t.id,
          blob: t.blob,
          width: t.width,
          height: t.height,
        })),
        savedAt: Date.now(),
      });
    }
  },

  toggleVariation: (id) => {
    const st = get();
    const selectedVariationIds = st.selectedVariationIds.includes(id)
      ? st.selectedVariationIds.filter((x) => x !== id) : [...st.selectedVariationIds, id];
    set({ selectedVariationIds });
    void cacheLastSelectionSession({ aspectRatio: st.aspectRatio, targetResolution: st.targetResolution,
      selectedVariationIds,
      tiles: st.variations.map(({ id, blob, width, height }) => ({ id, blob, width, height })), savedAt: Date.now() });
  },

  restoreSelectionSession: (session) => {
    const hydrated: VariationTile[] = session.tiles.map((t) => ({
      id: t.id,
      blob: t.blob,
      url: URL.createObjectURL(t.blob),
      width: t.width,
      height: t.height,
    }));
    set({
      aspectRatio: session.aspectRatio,
      targetResolution: TARGET_RESOLUTIONS.find(size => size === session.targetResolution) ?? '4K',
      variations: hydrated,
      selectedVariationIds: session.selectedVariationIds ?? (session.selectedVariationId != null ? [session.selectedVariationId] : []),
      ...visit(get(), 'select_variation'),
      errorMessage: null,
    });
  },
  setPendingLoad: (pendingLoad) => set({ pendingLoad }),
  setProgress: (progress) => set({ progress }),
  setErrorMessage: (errorMessage) => set({ errorMessage }),

  openSceneInStudio: (scene, opts) =>
    get().openProjectInStudio({ scenes: [scene], activeSceneId: scene.id, layout: 'carousel' }, opts),

  requestOpenProject: (project) => {
    const state = get();
    if (state.stage === 'studio' && state.hasUnsavedChanges) {
      set({
        unsavedExitTarget: project,
        pendingLoad: state.stagePath.includes('load') ? state.pendingLoad : null,
        slidersOpen: false,
        exportOpen: false,
        infoModalOpen: false,
        ...closedLayers,
      });
      return;
    }
    state.openProjectInStudio(project);
  },

  openProjectInStudio: (project, opts) => {
    const scenes = project.scenes.map(scene => ({
      ...scene,
      surfaces: scene.surfaces.map(s => ({
        ...s,
        originalCorners: s.originalCorners ?? s.corners.map(p => ({ ...p })) as typeof s.corners,
      })),
    }));
    if (!scenes.length) throw new Error('Project has no images.');
    const scene = scenes.find((s) => s.id === project.activeSceneId) ?? scenes[0];
    ++pinRequest;
    const editRevision = Symbol();
    const firstSurf = scene.surfaces[0];
    const lastEl = firstSurf?.elements[firstSurf.elements.length - 1];
    set({
      ...visit(get(), 'studio'),
      scene,
      scenes,
      projectRevision: get().projectRevision + 1,
      previewOnly: Boolean(opts?.previewOnly),
      activeSurfaceId: firstSurf?.id ?? 1,
      selectedElementId: lastEl?.id ?? null,
      studioLeftView: 'auto',
      editPinsMode: false,
      ...closedLayers,
      slidersOpen: false,
      exportOpen: false,
      infoModalOpen: false,
      editRevision,
      savedRevision: opts?.markUnsaved ? null : editRevision,
      editGesture: undefined,
      hasUnsavedChanges: Boolean(opts?.markUnsaved),
      unsavedExitTarget: null,
      historyPast: [],
      historyFuture: [],
      errorMessage: null,
    });
  },

  selectScene: (id) => {
    const current = get();
    const scene = current.scenes.find((s) => s.id === id);
    if (!scene || current.scene?.id === id) return;
    const surface = scene.surfaces.find((s) => s.id === current.activeSurfaceId) ?? scene.surfaces[0];
    // Keep shared artwork selected only if it was already selected on the previous photo.
    const selectedElementId = surface?.elements.find(el => el.id === current.selectedElementId)?.id ?? null;
    ++pinRequest;
    set({ scene, activeSurfaceId: surface?.id ?? 1, selectedElementId,
      editGesture: undefined, editPinsMode: false, ...closedLayers });
  },
  deleteScene: (id) => {
    const st = get();
    if (st.scenes.length <= 1) { notify('Keep at least one image in the project.', 'info'); return; }
    const index = st.scenes.findIndex((s) => s.id === id);
    if (index < 0 || !st.scene) return;
    ++pinRequest;
    const scenes = st.scenes.filter((s) => s.id !== id);
    const scene = st.scene.id === id ? scenes[Math.min(index, scenes.length - 1)] : st.scene;
    set({ ...recordEdit(st), scenes, scene, activeSurfaceId: scene.surfaces[0]?.id ?? 1,
      selectedElementId: null, editPinsMode: false, ...closedLayers });
    notify('Image removed', 'success');
  },

  setActiveSurfaceId: (activeSurfaceId) =>
    set((s) => {
      const surf = s.scene?.surfaces.find((x) => x.id === activeSurfaceId);
      const topEl = surf?.elements[surf.elements.length - 1];
      return {
        activeSurfaceId,
        selectedElementId: topEl?.id ?? null,
      };
    }),

  setSelectedElementId: (selectedElementId) => set({ selectedElementId }),
  setStudioLeftView: (studioLeftView) => set({ studioLeftView }),
  setEditPinsMode: (editPinsMode) => set({ editPinsMode, ...(editPinsMode && closedLayers) }),
  setDebugView: (debugView) => set(s => s.layersViewOpen ? { debugView } : s),
  setLayersViewOpen: (open) => set(open ? {
    layersViewOpen: true,
    slidersOpen: false,
    exportOpen: false,
    infoModalOpen: false,
    editPinsMode: false,
  } : closedLayers),
  setSlidersOpen: (slidersOpen) =>
    set((s) => ({
      slidersOpen,
      ...(slidersOpen && closedLayers),
      exportOpen: slidersOpen ? false : s.exportOpen,
      infoModalOpen: slidersOpen ? false : s.infoModalOpen,
    })),
  setExportTab: (exportTab) => set({ exportTab }),
  setExportOpen: (exportOpen) =>
    set((s) => ({
      exportOpen,
      ...(exportOpen && closedLayers),
      editGesture: s.editGesture === RENAME ? undefined : s.editGesture,
      slidersOpen: exportOpen ? false : s.slidersOpen,
      infoModalOpen: exportOpen ? false : s.infoModalOpen,
    })),
  setInfoModalOpen: (infoModalOpen) =>
    set((s) => ({
      infoModalOpen,
      slidersOpen: infoModalOpen ? false : s.slidersOpen,
      exportOpen: infoModalOpen ? false : s.exportOpen,
      ...(infoModalOpen && closedLayers),
    })),
  setSceneDepthMap: (depth) => {
    set((s) => {
      if (!s.scene) return s;
      return {
        ...recordEdit(s),
        scene: {
          ...s.scene,
          layers: {
            ...s.scene.layers,
            depthBlob: depth.depthBlob,
            depthUrl: depth.depthUrl,
            depthSource: depth.depthSource,
          },
        },
      };
    });

  },
  addCanvasElement: (surfaceId, element) =>
    set((s) => {
      if (!s.scene?.surfaces.some(surface => surface.id === surfaceId)) return s;
      return {
        ...recordEdit(s),
        selectedElementId: element.id,
        // Always switch back to Final composite view when dropping artwork (never stay stuck on UV/Mask inspect!)
        debugView: 0,
        scene: {
          ...s.scene,
          surfaces: s.scene.surfaces.map((surf) => {
            if (surf.id !== surfaceId) return surf;
            const elements = [...surf.elements, element];
            return { ...surf, elements, media: element.media };
          }),
        },
      };
    }),

  updateCanvasElement: (surfaceId, elementId, patch, gesture) =>
    set((s) => {
      if (!s.scene) return s;
      const current = s.scene.surfaces.find(surf => surf.id === surfaceId)?.elements.find(el => el.id === elementId);
      if (!current || (Object.keys(patch) as (keyof typeof patch)[]).every(key => patch[key] === current[key])) return s;
      return {
        ...recordEdit(s, gesture),
        scene: {
          ...s.scene,
          surfaces: s.scene.surfaces.map((surf) => {
            if (surf.id !== surfaceId) return surf;
            return {
              ...surf,
              elements: surf.elements.map((el) =>
                el.id === elementId ? { ...el, ...patch } : el
              ),
            };
          }),
        },
      };
    }),

  deleteCanvasElement: (surfaceId, elementId) =>
    set((s) => {
      if (!s.scene?.surfaces.find(surface => surface.id === surfaceId)?.elements.some(el => el.id === elementId)) return s;
      let nextSelected: string | null = null;
      const surfaces = s.scene.surfaces.map((surf) => {
        if (surf.id !== surfaceId) return surf;
        const elements = surf.elements.filter((el) => el.id !== elementId);
        nextSelected = elements[elements.length - 1]?.id ?? null;
        return { ...surf, elements, media: elements[elements.length - 1]?.media ?? null };
      });
      return {
        ...recordEdit(s),
        selectedElementId: nextSelected,
        scene: { ...s.scene, surfaces },
      };
    }),

  clearSurfaceElements: (surfaceId) =>
    set((s) => {
      if (!s.scene) return s;
      const surf = s.scene.surfaces.find((x) => x.id === surfaceId);
      if (!surf || surf.elements.length === 0) return s;
      return {
        ...recordEdit(s),
        selectedElementId: null,
        scene: {
          ...s.scene,
          surfaces: s.scene.surfaces.map((x) =>
            x.id === surfaceId ? { ...x, elements: [], media: null } : x
          ),
        },
      };
    }),

  undo: () => { ++pinRequest; set(s => moveHistory(s, false)); },
  redo: () => { ++pinRequest; set(s => moveHistory(s, true)); },

  updateSurfaceTransform: (surfaceId, patch) =>
    set((s) => {
      if (!s.scene) return s;
      const current = s.scene.surfaces.find(surface => surface.id === surfaceId)?.transform;
      if (!current || (Object.keys(patch) as (keyof SurfaceTransform)[]).every(key => current[key] === patch[key])) return s;
      return {
        ...recordEdit(s),
        scene: {
          ...s.scene,
          surfaces: s.scene.surfaces.map((surf) =>
            surf.id === surfaceId
              ? { ...surf, transform: { ...surf.transform, ...patch } }
              : surf
          ),
        },
      };
    }),

  updateSurfaceCorners: async (surfaceId, corners, placementIndex = 0, gesture) => {
    const scene = get().scene;
    const surface = scene?.surfaces.find((s) => s.id === surfaceId);
    if (!scene || !surface) return;
    const revision = ++pinRequest;
    const current = surface.placements ? surface.placements[placementIndex]?.corners : surface.corners;
    if (!current || corners.every((pt, i) => pt.x === current[i].x && pt.y === current[i].y)) return;
    const updates = await Promise.all(scene.surfaces.map(async (s) => {
      if (s.placements) {
        if (s.id !== surfaceId || !s.placements[placementIndex]) return s;
        const { invH } = await wasmEngine.solveHomography(corners);
        const patch = { corners, invHomography: invH };
        // Only the projection changes. The visible cutout stays on the original photo.
        return { ...s, ...(placementIndex === 0 ? patch : {}),
          placements: s.placements.map((p, i) => i === placementIndex ? { ...p, ...patch } : p) };
      }
      const next = s.id === surfaceId ? corners : s.corners.map((point) => {
        const shared = surface.corners.findIndex((p) => Math.hypot((p.x - point.x) * scene.masterWidth, (p.y - point.y) * scene.masterHeight) < 2);
        return shared < 0 ? point : corners[shared];
      }) as typeof s.corners;
      if (s.id !== surfaceId && next.every((p, i) => p === s.corners[i])) return s;
      const { invH } = await wasmEngine.solveHomography(next);
      const xs = next.map((p) => p.x), ys = next.map((p) => p.y);
      return { ...s, originalCorners: s.originalCorners ?? s.corners, corners: next, invHomography: invH, bbox: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] as typeof s.bbox };
    }));
    if (get().scene?.id !== scene.id || pinRequest !== revision) return;
    set((state) => ({
      ...recordEdit(state, gesture),
      scene: { ...state.scene!, surfaces: state.scene!.surfaces.map((latest, i) => {
        const updated = updates[i];
        if (updated === scene.surfaces[i]) return latest;
        // Preserve edits to the artwork made while the worker solved this pin.
        return { ...latest, corners: updated.corners, bbox: updated.bbox,
          invHomography: updated.invHomography, placements: updated.placements };
      }) },
    }));
  },

  updateCompositing: (patch, gesture, board) =>
    set((s) => {
      if (!s.scene) return s;
      const scene=s.scene;
      const current=scene.compositing;
      const surface=board && scene.surfaces.find(x=>x.id===board);
      const global={...patch};
      let surfaces=scene.surfaces;
      if(surface && surface.placements){
        const finish={...surface.finish};
        let changed=false;
        for(const key of ['shadowStrength','reflectionStrength','inkBleed'] as const){
          if(global[key]!=null && (finish[key]??current[key])!==global[key]){
            finish[key]=global[key];
            changed=true;
          }
          delete global[key];
        }
        const strength=global.displacementStrength;
        delete global.displacementStrength;
        if(strength!=null && surface.placements.some(p=>(p.strength??current.displacementStrength)!==strength)) changed=true;
        if(changed) {
          const placements=strength==null?surface.placements:surface.placements.map(p=>({...p,strength}));
          surfaces=surfaces.map(x=>x===surface?{...x,finish,placements}:x);
        }
      }
      if (surfaces===scene.surfaces && (Object.keys(global) as (keyof CompositingSettings)[]).every(key => global[key] === current[key])) return s;
      return {...recordEdit(s, gesture),scene:{...scene,surfaces,compositing:{...current,...global}}};
    }),

  updateCrop: (patch, gesture) =>
    set((s) => {
      if (!s.scene) return s;
      const crop = s.scene.crop;
      const changes = (Object.keys(patch) as (keyof CropState)[]).filter(key => patch[key] !== crop[key]);
      if (!changes.length) return s;
      return {
        ...(changes.some(key => key !== 'active') ? recordEdit(s, gesture) : {}),
        scene: { ...s.scene, crop: { ...crop, ...patch } },
      };
    }),

  setTransparentBg: (transparentBg) =>
    set((s) => {
      if (!s.scene || !!s.scene.transparentBg === transparentBg) return s;
      return {
        ...recordEdit(s),
        ...(transparentBg && closedLayers),
        scene: {
          ...s.scene,
          transparentBg,
          crop: transparentBg ? { ...s.scene.crop, active: false } : s.scene.crop,
        },
      };
    }),

  setSceneObjectCutout: (cutout) => {
    set((s) => {
      if (!s.scene) return s;
      return {
        ...recordEdit(s),
        ...closedLayers,
        scene: {
          ...s.scene,
          transparentBg: true,
          crop: { ...s.scene.crop, active: false },
          layers: {
            ...s.scene.layers,
            objectMaskBlob: cutout.objectMaskBlob,
            objectMaskUrl: cutout.objectMaskUrl,
            objectBbox: cutout.objectBbox,
          },
        },
      };
    });
  },

  toggleSpread:at=>set(s=>{
    if(!s.scene) return s;
    const surfaces=pageLayout(s.scene.surfaces,at);
    if(surfaces===s.scene.surfaces) return s;
    return {...recordEdit(s),scene:{...s.scene,surfaces},activeSurfaceId:surfaces[at].id,selectedElementId:null};
  }),
  replaceMappedScene:(previous,next)=>set(s=>s.scene===previous?{...recordEdit(s),scene:next}:s),
  setSceneName: (name) =>
    set((s) => {
      if (!s.scene || s.scene.name === name) return s;
      return { ...recordEdit(s, RENAME), scene: { ...s.scene, name } };
    }),
}));

// Keep the active image and the collection atomic from the UI's point of view.
// Match artwork by product and printable part, using surface order in legacy projects.
useAppStore.subscribe((state, previous) => {
  if (!state.scene || state.scene === previous.scene || state.scenes !== previous.scenes) return;
  const artChanged = state.projectRevision === previous.projectRevision && state.scene.id === previous.scene?.id &&
    state.scene.surfaces.some((s, i) => s.elements !== previous.scene?.surfaces[i]?.elements);
  const scenes = state.scenes.map((s) => s.id === state.scene!.id ? state.scene! : artChanged ? shareArtwork(s, state.scene!) : s);
  if (scenes.some((s, i) => s !== state.scenes[i])) useAppStore.setState({ scenes });
});

export function getCurrentProject(): MockupProject {
  const { scenes, scene } = useAppStore.getState();
  return { scenes, activeSceneId: scene?.id ?? scenes[0]?.id ?? '', layout: 'carousel' };
}

// Deleted photos and artwork still need live URLs for Undo. Scan only on
// project replacement, branch discard or eviction, never on every drag frame.
function retainedUrls(s: AppState) {
  const scenes = new Set(s.scenes);
  if (s.scene) scenes.add(s.scene);
  if (s.unsavedExitTarget && typeof s.unsavedExitTarget === 'object') {
    for (const scene of s.unsavedExitTarget.scenes) scenes.add(scene);
  }
  for (const entry of [...s.historyPast, ...s.historyFuture]) {
    for (const scene of entry.scenes) scenes.add(scene);
  }
  const urls = new Set<string>();
  for (const scene of scenes) for (const url of sceneUrls(scene)) urls.add(url);
  return urls;
}

useAppStore.subscribe((state, previous) => {
  const replaced = state.projectRevision !== previous.projectRevision;
  const branched = previous.historyFuture.length && !state.historyFuture.length;
  const evicted = state.historyPast.length === MAX_HISTORY && previous.historyPast[0] !== state.historyPast[0];
  const dropped = previous.unsavedExitTarget && typeof previous.unsavedExitTarget === 'object' &&
    previous.unsavedExitTarget !== state.unsavedExitTarget;
  if (!replaced && !branched && !evicted && !dropped) return;
  const keep = retainedUrls(state);
  for (const url of retainedUrls(previous)) if (!keep.has(url)) URL.revokeObjectURL(url);
});

// Only the latest request for this visit may update the UI. Checking the stage
// alone misses Back → retry, when a previous request can finish in the same stage.
let loadRevision = 0;
let dismissLoadError: (() => void) | undefined;
export function beginLoad(options?: { preserveProcessing?: boolean }) {
  const { stage } = useAppStore.getState();
  // A bad file must not strand an active generation on its progress screen.
  const processing = stage === 'processing_final' || stage === 'generating_previews';
  const revision = options?.preserveProcessing && processing ? loadRevision : ++loadRevision;
  if (useAppStore.getState().errorMessage) useAppStore.setState({ errorMessage: null });
  return () => revision === loadRevision;
}
useAppStore.subscribe((state, previous) => {
  if (state.stage !== previous.stage || state.pendingLoad !== previous.pendingLoad) loadRevision++;
  // Retrying or leaving dismisses only the error for this load, never unrelated notifications.
  if (state.errorMessage !== previous.errorMessage) {
    dismissLoadError?.();
    dismissLoadError = state.errorMessage ? notify(state.errorMessage, 'error') : undefined;
  }
  if (previous.pendingLoad && state.pendingLoad !== previous.pendingLoad) {
    previous.pendingLoad.previewUrls.forEach(url => URL.revokeObjectURL(url));
  }
});

// Autosave only after edits settle. IndexedDB can clone shared artwork directly,
// avoiding thumbnail generation and a full nested ZIP export on every pause.
let cacheTimer = 0;
useAppStore.subscribe((state, previous) => {
  // Opening an example should not replace the last real session. Leave any
  // pending save intact until the first edit turns the example into a project.
  if (state.previewOnly || !state.scene || (state.scenes === previous.scenes
    && state.scene.id === previous.scene?.id)) return;
  window.clearTimeout(cacheTimer);
  const project = getCurrentProject();
  cacheTimer = window.setTimeout(() => {
    if (project.scenes.length) void cacheLastProject(project);
  }, 800);
});
