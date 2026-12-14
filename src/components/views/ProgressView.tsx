import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { motion } from 'motion/react';
import { useAppStore } from '../../store/useAppStore';
import type { ProgressInfo } from '../../types/mockup';
import { useMatchCut } from '../motionConfig';
import { ProgressStack } from './ProgressStack';
import { advanceCounter, estimateLimit, progressLines, progressPhrases } from './progressFeedback';
import { MESSAGE_SECONDS } from './progressMessages';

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

// Keyed by the real phase, so a new label appears immediately even if a
// previous phrase was midway through its interval.
export function ProgressLabel({ label, subject, complete, paused }: Pick<ProgressInfo, 'label' | 'subject'> & { complete: boolean; paused: boolean }) {
  const cut = useMatchCut();
  const [messages] = useState(() => {
    const { referenceImages, variationStrength, aspectRatio, targetResolution } = useAppStore.getState();
    return progressPhrases(label, subject, {
      hasReferences: referenceImages.length > 0, variationStrength, aspectRatio, targetResolution,
    }, Math.random);
  });
  const [index, setIndex] = useState(0);
  useEffect(() => {
    if (complete || paused || messages.length < 2) return;
    const timer = window.setInterval(() => setIndex(i => (i + 1) % messages.length), MESSAGE_SECONDS * 1000);
    return () => window.clearInterval(timer);
  }, [complete, paused, messages]);

  const [first, second] = progressLines(complete ? label : messages[index]);
  return (
    <motion.span key={index} {...cut.label} className="progress-title" aria-hidden="true">
      <span className="progress-lines">
        {first}{second && <><br />{second}</>}
        {!complete && <span className="progress-dots" data-paused={paused}>
          <span>.</span><span>.</span><span>.</span>
        </span>}
      </span>
    </motion.span>
  );
}

export const ProgressView: React.FC<{ paused: boolean }> = ({ paused }) => {
  const progress = useAppStore(s => s.progress);
  const status = useMemo(() => progressPhrases(progress.label, progress.subject)[0], [progress.label, progress.subject]);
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
    // A new job mounts a fresh view. Preserve the estimate across pauses and retries.
    if (paused && progress.percent < 100) return;
    let rafId = 0;
    let timer = 0;
    let lastTs = performance.now();

    const step = (now: number) => {
      const dt = Math.min(0.4, Math.max(0, (now - lastTs) / 1000));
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
      } else {
        valueRef.current = advanceCounter(cur, realTarget, dt);
      }

      liveDisplayedPct = valueRef.current;
      const rounded = valueRef.current === 100 ? 100 : Math.min(99, Math.round(valueRef.current));
      setDisplayPct((prev) => (prev === rounded ? prev : rounded));
      if (valueRef.current < realTarget || (realTarget >= 100 && !finishRampRef.current?.completed)) {
        rafId = requestAnimationFrame(step);
      } else if (rounded < estimateLimit(realTarget)) {
        // No frame loop for a number that changes only every few seconds.
        timer = window.setTimeout(() => step(performance.now()), 250);
      }
    };

    rafId = requestAnimationFrame(step);
    return () => {
      cancelAnimationFrame(rafId);
      window.clearTimeout(timer);
    };
  }, [progress.percent, paused]);

  return (
    <>
      <ProgressStack />
      <span className="sr-only" role="status">{status} {progress.detail}</span>
      {/* Keep the counter legible across both panels as the divider moves underneath it. */}
      {createPortal(
        <p
          role="progressbar" aria-label={status} aria-valuenow={displayPct}
          aria-valuetext={displayPct === 100 ? '100%' : `${displayPct}% estimated${paused ? ', paused' : ''}`}
          style={{ bottom: 'calc(var(--ui-space-4) + env(safe-area-inset-bottom, 0px))' }}
          className="fixed right-[var(--ui-space-5)] z-[55] pointer-events-none select-none font-display font-normal ui-type-counter tabular-nums-strict whitespace-nowrap text-white mix-blend-difference"
        >
          {displayPct}%
        </p>, document.body
      )}
    </>
  );
};
