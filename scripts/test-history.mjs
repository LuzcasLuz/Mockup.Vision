// Exercise the actual editor store without a browser, model calls or disk writes.
import assert from 'node:assert/strict';
import { createServer } from 'vite';

const vite = await createServer({
  configFile: false,
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
const oldRevoke = URL.revokeObjectURL;
try {
  const { useAppStore, getCurrentProject, beginLoad } = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const { wasmEngine } = await vite.ssrLoadModule('/src/engine/wasm/client.ts');
  let nextTimer = 0;
  const autosaves = new Set();
  globalThis.window = {
    clearTimeout(id) { autosaves.delete(id); },
    setTimeout(_, delay) { const id = ++nextTimer; if (delay === 800) autosaves.add(id); return id; },
  };
  const released = new Set();
  URL.revokeObjectURL = url => released.add(url);
  const state = useAppStore.getState;
  const editor = state();
  const points = (x = 0) => [{ x, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }];
  const scene = id => ({
    id, name: id, masterWidth: 800, masterHeight: 600,
    crop: { active: false, aspectLock: 'original', x: 0, y: 0, w: 1, h: 1 },
    compositing: { filmStrength: .16 }, layers: { masterUrl: 'blob:' + id },
    surfaces: [{ id: 1, elements: [], corners: points(), invHomography: [1], aspectRatio: 1 }],
  });
  const art = { id: 'art', x: .5, media: { objectUrl: 'blob:art', previewUrl: 'blob:small' } };
  const countArt = () => state().scenes.map(photo => photo.surfaces[0].elements.length);

  editor.openProjectInStudio({ scenes: [scene('a'), scene('b')], activeSceneId: 'a' }, { previewOnly: true });
  editor.updateCrop({ active: true });
  editor.updateCrop({ active: false });
  editor.selectScene('b');
  editor.selectScene('a');
  assert.equal(autosaves.size, 0, 'trying an example should preserve the previous session');
  editor.addCanvasElement(1, art);
  assert.equal(autosaves.size, 1);
  assert.deepEqual(countArt(), [1, 1]);
  editor.markSceneSaved();
  editor.undo();
  assert.deepEqual(countArt(), [0, 0]);
  assert.equal(state().hasUnsavedChanges, true);
  editor.goBack();
  assert.equal(state().unsavedExitTarget, 'home');
  editor.cancelUnsavedExit();
  editor.redo();
  assert.equal(state().hasUnsavedChanges, false);

  const cropGesture = Symbol();
  editor.updateCrop({ active: true });
  for (const w of [.97, .9, .7]) editor.updateCrop({ w }, cropGesture);
  editor.updateCrop({ active: false });
  assert.equal(state().historyPast.length, 2);
  editor.selectScene('b');
  editor.undo();
  assert.equal(state().scene.id, 'a');
  assert.equal(state().scene.crop.active, false);
  assert.equal(state().scene.crop.w, 1);
  assert.deepEqual(countArt(), [1, 1]);
  assert.equal(state().hasUnsavedChanges, false);
  editor.selectScene('b');
  editor.redo();
  assert.equal(state().scene.id, 'a');
  assert.equal(state().scene.crop.w, .7);
  assert.equal(state().scenes[1].crop.w, 1);
  assert.equal(state().hasUnsavedChanges, true);

  const move = Symbol();
  editor.updateCanvasElement(1, 'art', { x: .3 }, move);
  editor.updateCanvasElement(1, 'art', { x: .2 }, move);
  editor.markSceneSaved();
  editor.undo();
  assert.equal(state().scenes[1].surfaces[0].elements[0].x, .5);
  editor.updateCanvasElement(1, 'art', { x: .5 });
  assert.equal(state().historyFuture.length, 1, 'a no-op preserves redo');
  editor.updateCanvasElement(1, 'art', { x: .1 }, Symbol());
  assert.equal(state().historyFuture.length, 0);
  assert.equal(state().hasUnsavedChanges, true, 'a new edit at the save depth is a different revision');
  editor.clearSurfaceElements(1);
  assert.deepEqual(countArt(), [0, 0]);
  editor.undo();
  assert.deepEqual(countArt(), [1, 1]);
  assert.equal(state().selectedElementId, 'art');
  assert.equal(released.has('blob:art'), false);

  const pin = Symbol();
  wasmEngine.solveHomography = async corners => ({ invH: [corners[0].x] });
  await editor.updateSurfaceCorners(1, points(.1), 0, pin);
  await editor.updateSurfaceCorners(1, points(.2), 0, pin);
  assert.equal(state().scene.surfaces[0].invHomography[0], .2);
  editor.undo();
  assert.equal(state().scene.surfaces[0].corners[0].x, 0);
  assert.equal(state().scene.surfaces[0].invHomography[0], 1);
  editor.redo();
  const pending = editor.updateSurfaceCorners(1, points(.4), 0, pin);
  editor.undo();
  await pending;
  assert.equal(state().scene.surfaces[0].corners[0].x, 0, 'a late worker result must not override undo');
  editor.redo();

  // Layer inspection must never leave a map over the canvas after dismissal.
  const beforeInspection = state().editRevision;
  for (const view of [1, 4, 9, 15]) {
    editor.setLayersViewOpen(true);
    assert.equal(state().debugView, 0, 'Layers opens on Final');
    editor.setDebugView(view);
    assert.equal(state().debugView, view);
    editor.setLayersViewOpen(false);
    assert.equal(state().debugView, 0, 'closing Layers restores Final');
  }
  editor.setDebugView(1);
  assert.equal(state().debugView, 0, 'a late selection cannot reapply a closed preview');
  for (const toggle of [editor.setSlidersOpen, editor.setInfoModalOpen, editor.setExportOpen, editor.setEditPinsMode]) {
    editor.setLayersViewOpen(true);
    editor.setDebugView(1);
    toggle(true);
    assert.equal(state().layersViewOpen, false);
    assert.equal(state().debugView, 0, 'switching tools restores Final');
    toggle(false);
  }
  assert.equal(state().editRevision, beforeInspection, 'inspecting maps leaves the project unchanged');

  const offsetDrag = Symbol();
  const beforeOffset = state().historyPast.length;
  editor.setSlidersOpen(true);
  for (const maskOffset of [0.25, 1, -0.75]) editor.updateCompositing({ maskOffset }, offsetDrag, 1);
  assert.equal(state().historyPast.length, beforeOffset + 1, 'group offset drag into one edit');
  assert.equal(state().scene.compositing.maskOffset, -0.75);
  editor.undo();
  assert.equal(state().scene.compositing.maskOffset ?? 0, 0);
  editor.redo();
  assert.equal(state().scene.compositing.maskOffset, -0.75);
  editor.setSlidersOpen(false);
  const slider = Symbol();
  for (const filmStrength of [.2, .4, .8]) editor.updateCompositing({ filmStrength }, slider);
  editor.selectScene('b');
  editor.undo();
  assert.equal(state().scene.compositing.filmStrength, .16);
  editor.redo();
  assert.equal(state().scene.compositing.filmStrength, .8);
  editor.markSceneSaved();
  editor.deleteScene('a');
  assert.equal(getCurrentProject().scenes.length, 1);
  assert.equal(released.has('blob:a'), false);
  editor.undo();
  assert.equal(getCurrentProject().scenes.length, 2);
  assert.equal(state().hasUnsavedChanges, false);
  editor.redo();
  editor.clearSurfaceElements(1);
  for (let i = 0; i < 65; i++) editor.updateCompositing({ filmStrength: 1 + i / 100 });
  assert.equal(state().historyPast.length, 60);
  assert.deepEqual(released, new Set(['blob:a', 'blob:art', 'blob:small']));
  editor.openSceneInStudio(scene('new'), { markUnsaved: true });
  assert.equal(released.has('blob:b'), true);
  editor.setSceneName('Projet');
  editor.setSceneName('Projeto');
  editor.undo();
  assert.equal(state().scene.name, 'new');
  assert.equal(state().hasUnsavedChanges, true, 'new projects stay unsaved until explicitly saved');
  assert.doesNotThrow(() => structuredClone(getCurrentProject()));
  const drop = id => editor.requestOpenProject({ scenes: [scene(id)], activeSceneId: id, layout: 'carousel' });
  drop('cancelled');
  assert.equal(state().scene.id, 'new');
  editor.cancelUnsavedExit();
  assert.equal(state().hasUnsavedChanges, true);
  assert.ok(released.has('blob:cancelled') && !released.has('blob:new'));
  drop('superseded');
  drop('confirmed');
  assert.ok(released.has('blob:superseded'));
  editor.confirmLeaveWithoutSaving();
  assert.equal(state().scene.id, 'confirmed');
  assert.ok(released.has('blob:new') && !released.has('blob:confirmed'));
  assert.equal(state().hasUnsavedChanges, false);
  drop('direct');
  assert.equal(state().scene.id, 'direct');
  assert.equal(state().unsavedExitTarget, null);
  assert.equal(state().pendingLoad, null);
  assert.equal(state().stage, 'studio');
  console.log('Project history, edit grouping, saved revisions, preview isolation and URL retention passed.');

  // Browser traversal is asynchronous, unlike the editor's undo stack.
  const { connectBrowserHistory } = await vite.ssrLoadModule('/src/store/browserHistory.ts');
  const entries = [];
  let cursor = 0;
  const listeners = new Set();
  const history = {
    get state() { return entries[cursor]; },
    replaceState(entry) { entries[cursor] = structuredClone(entry); },
    pushState(entry) { entries.splice(++cursor, Infinity, structuredClone(entry)); },
    go(delta) {
      queueMicrotask(() => {
        assert.ok(entries[cursor + delta], 'Navigation left the app');
        cursor += delta;
        listeners.forEach(listener => listener({ state: this.state }));
      });
    },
  };
  window.history = history;
  window.addEventListener = (_, fn) => listeners.add(fn);
  window.removeEventListener = (_, fn) => listeners.delete(fn);
  globalThis.document = { querySelector: () => null };
  const check = async (stage, index) => {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(state().stage, stage);
    assert.equal(cursor, index);
    assert.deepEqual(history.state.path, state().stagePath);
  };
  useAppStore.setState(useAppStore.getInitialState());
  const cleanup = connectBrowserHistory();
  cleanup(); // React StrictMode mounts effects twice.
  const disconnect = connectBrowserHistory();
  editor.setStage('home');
  editor.setApiModalOpen(true);
  history.go(-1);
  await check('home', 0);
  assert.equal(state().apiModalOpen, false);
  history.go(1);
  await check('home', 1);
  assert.equal(state().apiModalOpen, true);
  editor.setStage('create');
  await check('create', 1);
  assert.equal(state().apiModalOpen, false);
  editor.setStage('generating_previews');
  const active = beginLoad();
  history.go(-1);
  await check('create', 1);
  assert.equal(active(), false);
  editor.setStage('generating_previews');
  useAppStore.setState({ variations: [{ id: 1 }], selectedVariationIds: [1] });
  editor.setStage('select_variation');
  editor.setStage('processing_final');
  editor.openSceneInStudio(scene('private-name'), { markUnsaved: true });
  assert.equal(entries.length, 4);
  assert.ok(!JSON.stringify(entries).includes('private-name'));
  history.go(-1);
  await check('studio', 3);
  assert.equal(state().unsavedExitTarget, 'select_variation');
  editor.cancelUnsavedExit();
  editor.goBack();
  editor.markSceneSaved();
  editor.confirmLeaveWithoutSaving();
  await check('select_variation', 2);
  assert.deepEqual(state().selectedVariationIds, [1]);
  editor.setStage('home');
  await check('home', 0);
  history.go(3);
  await check('studio', 3);
  assert.equal(state().scene.id, 'private-name');
  history.go(-3);
  await check('home', 0);

  const input = { previewUrls: ['blob:input'] };
  editor.setPendingLoad(input);
  editor.setStage('load');
  editor.setStage('processing_final');
  editor.openSceneInStudio(scene('from-file'));
  history.go(-1);
  await check('load', 1);
  assert.equal(state().pendingLoad, input);
  editor.goBack();
  await check('home', 0);
  history.go(1);
  await check('load', 1);
  assert.ok(!released.has('blob:input'));
  history.go(-1);
  await check('home', 0);
  editor.setStage('create');
  assert.ok(released.has('blob:input'));
  assert.equal(entries.length, 2, 'A new branch replaces Forward');
  disconnect();
  assert.equal(listeners.size, 0);
  console.log('Browser Back and Forward, cancellation, unsaved exits and preview lifetimes passed.');
} finally {
  URL.revokeObjectURL = oldRevoke;
  await vite.close();
}
