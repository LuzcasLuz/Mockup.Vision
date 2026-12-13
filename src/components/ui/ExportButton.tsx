import { useState, type ReactNode } from 'react';
import { motion, useAnimationFrame, useMotionValue, useReducedMotion, useTransform } from 'motion/react';
import { PillButton } from './Controls';

export function useExportProgress() {
  const [progress, setProgress] = useState<number | null>(null);
  const report = (percent: number) => setProgress(current => Math.max(current ?? 1, Math.min(99, percent)));
  const reset = () => setProgress(null);
  const finish = async () => {
    // The browser already has the download. Let the completed button paint before dismissal.
    setProgress(100);
    await new Promise(resolve => setTimeout(resolve, 320));
  };
  return { progress, busy: progress !== null, report, finish, reset };
}

function ExportMeter({ target }: { target: number }) {
  const reduced = useReducedMotion();
  const value = useMotionValue(1);
  const fill = useTransform(value, p => `translateX(${p - 100}%)`);
  const counter = useTransform(value, p => `translateX(${100 - p}%)`);
  const [percent, setPercent] = useState(1);

  useAnimationFrame((_, delta) => {
    const current = value.get();
    if (current === 100) return;
    // Catch up quickly, then slow down as the estimate moves past a milestone.
    const gap = target - current;
    const drift = Math.min(7.5 / (1 + Math.max(0, -gap)), (100 - current) / 10);
    const step = Math.max(gap * (1 - Math.exp(-delta / 120)), drift * delta / 1000);
    const next = reduced ? target : target === 100
      ? Math.min(100, current + delta * 0.65)
      : Math.min(99.9, current + step);
    value.set(next);
    if (Math.floor(next) !== percent) setPercent(Math.floor(next));
  });

  const label = `${percent}%`;
  return (
    <span className="export-meter" role="progressbar" aria-label="Export progress" aria-valuenow={percent}>
      {label}
      <motion.span aria-hidden="true" className="export-meter-fill" style={{ transform: fill }}>
        <motion.span style={{ transform: counter }}>{label}</motion.span>
      </motion.span>
    </span>
  );
}

export function ExportButton({ progress, onClick, disabled, className, children }: {
  progress: number | null;
  onClick: () => void;
  disabled?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <PillButton primary className={`export-button ${className ?? ''}`} disabled={disabled || progress !== null}
      aria-busy={progress !== null} onClick={onClick}>
      {progress === null ? children : <ExportMeter target={progress} />}
    </PillButton>
  );
}
