import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useAppStore } from '../../store/useAppStore';
import type { ProgressInfo } from '../../types/mockup';
import { ProgressStack } from './ProgressStack';

interface FinishRamp {
  startVal: number;
  startTs: number;
  durationMs: number;
  landedAt: number | null;
  completed: boolean;
}

// Lightweight module coordinator so callers wait until the giant counter finishes
// rolling smoothly to 100% (~0.45s–0.80s) instead of unmounting abruptly at 84%.
let liveDisplayedPct = 1;
let activeProgressMounted = false;
let finishCompletedForCurrentJob = false;
let finishResolvers: Array<() => void> = [];

function flushFinishResolvers(): void {
  if (finishResolvers.length === 0) return;
  const list = finishResolvers;
  finishResolvers = [];
  for (const fn of list) fn();
}

/**
 * Adaptive finish ramp duration:
 * - Jumps >= 10% (e.g. 60%->100% or 84%->100%): full 800ms (0.8s) smooth roll-up
 * - Tiny remaining gaps (e.g. 95%->100%): ~480ms–760ms so it feels crisp without dragging
 */
export function computeFinishRampMs(fromPct: number): number {
  const gap = Math.max(0, 100 - fromPct);
  if (gap <= 0.5) return 160;
  if (gap >= 10) return 800;
  return Math.round(450 + gap * 35);
}

/**
 * Triggers 100% on ProgressView and resolves right after the numbers finish smoothly
 * rolling up to 100% (plus a crisp 90ms landing beat so 100% clearly registers).
 */
export function waitForSmoothProgress100(
  setProgress: (info: ProgressInfo) => void,
  finalLabel?: string
): Promise<void> {
  const curProgress = useAppStore.getState().progress;
  if (curProgress.percent < 100 || (finalLabel && finalLabel !== curProgress.label)) {
    setProgress({
      ...curProgress,
      percent: 100,
      label: finalLabel ?? curProgress.label,
    });
  }

  if (!activeProgressMounted || finishCompletedForCurrentJob) {
    return Promise.resolve();
  }

  const maxWaitMs = computeFinishRampMs(liveDisplayedPct) + 380;
  return new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(safetyTimer);
      resolve();
    };
    finishResolvers.push(done);
    const safetyTimer = window.setTimeout(done, maxWaitMs);
  });
}

export const ProgressView: React.FC = () => {
  const progress = useAppStore(s => s.progress);
  const [displayPct, setDisplayPct] = useState(() => Math.max(1, Math.min(99, progress.percent)));
  const valueRef = useRef(Math.max(1, Math.min(99, progress.percent)));
  const finishRampRef = useRef<FinishRamp | null>(null);

  useEffect(() => {
    activeProgressMounted = true;
    finishCompletedForCurrentJob = false;
    liveDisplayedPct = valueRef.current;
    return () => {
      activeProgressMounted = false;
      finishCompletedForCurrentJob = false;
      finishRampRef.current = null;
      flushFinishResolvers();
    };
  }, []);

  useEffect(() => {
    // Reset cleanly when a brand-new job begins near 0
    if (progress.percent < 100 && progress.percent < valueRef.current - 35) {
      const start = Math.max(1, progress.percent);
      valueRef.current = start;
      liveDisplayedPct = start;
      finishRampRef.current = null;
      finishCompletedForCurrentJob = false;
      setDisplayPct(start);
    }
    // Animate only to a reported milestone. A paused batch must not keep advancing.
    let rafId = 0;
    let lastTs = performance.now();

    const step = (now: number) => {
      const dt = Math.min(0.1, Math.max(0.004, (now - lastTs) / 1000));
      lastTs = now;

      const cur = valueRef.current;
      const realTarget = progress.percent;

      if (realTarget >= 100) {
        let ramp = finishRampRef.current;
        if (!ramp) {
          const startVal = Math.min(99.5, cur);
          ramp = {
            startVal,
            startTs: now,
            durationMs: computeFinishRampMs(startVal),
            landedAt: null,
            completed: false,
          };
          finishRampRef.current = ramp;
        }

        const t = Math.min(1, (now - ramp.startTs) / Math.max(1, ramp.durationMs));
        // Silky ease-out rolling up into 98 -> 99 -> 100
        const eased = 1 - Math.pow(1 - t, 2.35);
        valueRef.current = t >= 1 ? 100 : ramp.startVal + (100 - ramp.startVal) * eased;

        if (t >= 1) {
          if (ramp.landedAt === null) {
            ramp.landedAt = now;
          } else if (!ramp.completed && now - ramp.landedAt >= 90) {
            ramp.completed = true;
            finishCompletedForCurrentJob = true;
            flushFinishResolvers();
          }
        }
      } else if (cur < realTarget) {
        // Smooth capped catch-up toward real milestone so intermediate leaps never skip abruptly
        const gap = realTarget - cur;
        const speedPerSec = Math.min(44, Math.max(gap * 2.1, 9.0));
        valueRef.current = Math.min(realTarget, cur + speedPerSec * dt);
      }

      liveDisplayedPct = valueRef.current;
      const rounded = valueRef.current === 100 ? 100 : Math.min(99, Math.round(valueRef.current));
      setDisplayPct((prev) => (prev === rounded ? prev : rounded));
      if (valueRef.current < realTarget || (realTarget >= 100 && !finishRampRef.current?.completed)) {
        rafId = requestAnimationFrame(step);
      }
    };

    rafId = requestAnimationFrame(step);
    return () => cancelAnimationFrame(rafId);
  }, [progress.percent]);

  return (
    <>
      <ProgressStack />
      <span className="sr-only" role="status">{progress.label} {progress.detail}</span>
      {/* Keep the counter legible across both panels as the divider moves underneath it. */}
      {createPortal(
        <p
          role="progressbar" aria-label={progress.label} aria-valuenow={displayPct}
          style={{ bottom: 'calc(var(--ui-space-4) + env(safe-area-inset-bottom, 0px))' }}
          className="fixed right-[var(--ui-space-5)] z-[55] pointer-events-none select-none font-display font-normal ui-type-counter tabular-nums-strict whitespace-nowrap text-white mix-blend-difference"
        >
          {displayPct}%
        </p>, document.body
      )}
    </>
  );
};
