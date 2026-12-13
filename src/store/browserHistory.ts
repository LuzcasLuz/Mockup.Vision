import { useAiConsent } from './useAiConsent';
import { useAppStore } from './useAppStore';

// Home has no earlier in-app entry to catch Back while its key sheet is open.
function entry(state: ReturnType<typeof useAppStore.getState>) {
  return {
    mockupVision: performance.timeOrigin, path: state.stagePath,
    homeKey: state.stage === 'home' && state.apiModalOpen,
  };
}

function depth(step: ReturnType<typeof entry>) {
  return step.path.length + (step.homeKey ? 1 : 0);
}

// Only screen names belong in history. Files and form values stay in memory.
export function connectBrowserHistory() {
  const history = window.history;
  try {
    history.replaceState(entry(useAppStore.getState()), '');
  } catch {
    // Embedded editors may not have permission to change browser history.
    return;
  }

  const unsubscribe = useAppStore.subscribe((state, previous) => {
    if (state.stagePath === previous.stagePath && state.apiModalOpen === previous.apiModalOpen) return;
    const current = history.state;
    if (current?.mockupVision !== performance.timeOrigin) return;
    const next = entry(state);
    const delta = depth(next) - depth(current);
    // A popstate has already moved the browser to the requested step.
    if (delta < 0) history.go(delta);
    else if (delta > 0) history.pushState(next, '');
    else if (current.homeKey !== next.homeKey) history.replaceState(next, '');
  });

  function onPopState(event: PopStateEvent) {
    // After a reload an older entry no longer owns live blobs. Make it a
    // working Home entry so subsequent clicks can start a new path.
    const expired = event.state?.mockupVision !== performance.timeOrigin;
    const destination: ReturnType<typeof entry> = expired ? entry(useAppStore.getInitialState()) : event.state;
    if (expired) history.replaceState(destination, '');
    const { path, homeKey } = destination;
    const target = path.at(-1);
    const state = useAppStore.getState();
    const offset = depth(entry(state)) - depth(destination);
    if (!target || !offset) return;

    // Return to the original entry when a dialog consumes Back. Pushing a
    // replacement here would delete Forward and break cancellation.
    const tray = document.querySelector<HTMLDialogElement>('dialog.tray-root[open]');
    const decide = useAiConsent.getState().decide;
    if (state.stage === 'home' && !decide && (homeKey || state.apiModalOpen)) {
      state.setApiModalOpen(homeKey);
      return;
    }
    if (tray || decide || state.apiModalOpen || state.unsavedExitTarget) {
      history.go(offset);
      if (tray) tray.dispatchEvent(new Event('cancel', { cancelable: true }));
      else if (decide) decide(false);
      else if (state.apiModalOpen) state.setApiModalOpen(false);
      return;
    }
    if (state.stage === 'generating_previews' || state.stage === 'processing_final') {
      history.go(offset);
      state.goBack();
      return;
    }
    if ((target === 'load' && !state.pendingLoad) ||
        (target === 'select_variation' && !state.variations.length) ||
        (target === 'studio' && !state.scene)) {
      history.go(offset);
      return;
    }
    state.setStage(target, { path });
    // The store keeps Studio mounted until the user saves or discards.
    if (useAppStore.getState().unsavedExitTarget) history.go(offset);
  }

  window.addEventListener('popstate', onPopState);
  return () => {
    window.removeEventListener('popstate', onPopState);
    unsubscribe();
  };
}
