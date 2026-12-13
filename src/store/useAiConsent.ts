import { create } from 'zustand';

// Version the notice independently from the key. Existing users must also opt in.
const storageKey = 'mockup_vision_ai_terms';
const version = '1';
let sessionOnly = false;

function accepted() {
  try { return sessionOnly || localStorage.getItem(storageKey) === version; }
  catch { return sessionOnly; }
}

export function forgetAiConsent() {
  sessionOnly = false;
  try { localStorage.removeItem(storageKey); } catch { /* Storage may be blocked. */ }
}

type Decision = (allow: boolean) => void;
export const useAiConsent = create<{ decide?: Decision }>(() => ({}));

export function requestAiConsent(): Promise<boolean> {
  if (accepted()) return Promise.resolve(true);
  // A double tap must never queue a second billable action.
  if (useAiConsent.getState().decide) return Promise.resolve(false);
  return new Promise(resolve => {
    const decide: Decision = allow => {
      if (useAiConsent.getState().decide !== decide) return;
      if (allow) {
        try { localStorage.setItem(storageKey, version); }
        catch { sessionOnly = true; }
      }
      useAiConsent.setState({ decide: undefined });
      resolve(allow);
    };
    useAiConsent.setState({ decide });
  });
}
