import React, { useEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import { designTokens } from '../../design/tokens';
import { SNAP_TAP } from '../motionConfig';

export interface SliderColumnSpec {
  key: string;
  label: string;
  ariaLabel?: string;
  value: number;
  defaultValue: number;
  min: number;
  max: number;
  step: number;
  nudgeStep?: number;
  unit?: string;
  formatValue: (v: number) => string;
  onChange: (v: number) => void;
}

export const VerticalTactileSlider: React.FC<{
  spec: SliderColumnSpec;
  panelDark: string;
  trackMid: string;
  accentLight: string;
  compact: boolean;
  onStartGesture: () => void;
}> = ({ spec, panelDark, trackMid, accentLight, compact, onStartGesture }) => {
  const trackRef = useRef<HTMLDivElement>(null);
  const activePointerIdRef = useRef<number | null>(null);
  const frame = useRef(0);
  const pointerY = useRef(0);
  const lastWheel = useRef(-Infinity);
  const trackBounds = useRef<DOMRect | null>(null);
  useEffect(() => () => cancelAnimationFrame(frame.current), []);
  const [dragging, setDragging] = useState(false);
  const [focused, setFocused] = useState(false);
  const [rubberY, setRubberY] = useState(0);

  const metrics = compact ? designTokens.slider.compact : designTokens.slider.wide;
  const trackW = metrics.width;
  const trackH = metrics.height;
  const knobSize = metrics.knob;
  const trackPad = designTokens.slider.padding;
  const travelPx = trackH - knobSize - trackPad * 2;

  const clamped = Math.max(spec.min, Math.min(spec.max, spec.value));
  const formatted = spec.formatValue(clamped);
  const valueText = formatted + (spec.unit ?? '');
  const norm = (clamped - spec.min) / Math.max(1e-6, spec.max - spec.min);
  const knobTop = trackPad + (1 - norm) * travelPx;

  const quantize = (raw: number) => {
    const steps = Math.round((raw - spec.min) / spec.step);
    const snapped = spec.min + steps * spec.step;
    return Math.max(spec.min, Math.min(spec.max, Number(snapped.toFixed(4))));
  };

  const applyFromClientY = (clientY: number) => {
    const rect = trackBounds.current;
    if (!rect) return;
    const topEdge = rect.top + trackPad + knobSize * 0.5;
    const bottomEdge = rect.bottom - trackPad - knobSize * 0.5;
    const rawT = 1 - (clientY - topEdge) / Math.max(1, bottomEdge - topEdge);
    const clampedT = Math.max(0, Math.min(1, rawT));

    let over = 0;
    if (rawT > 1) {
      over = -Math.min(6, (rawT - 1) * 18);
    } else if (rawT < 0) {
      over = Math.min(6, -rawT * 18);
    }
    setRubberY(over);
    spec.onChange(quantize(spec.min + clampedT * (spec.max - spec.min)));
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if (activePointerIdRef.current !== null) return;
    activePointerIdRef.current = e.pointerId;
    trackBounds.current = e.currentTarget.getBoundingClientRect();
    e.currentTarget.setPointerCapture(e.pointerId);
    lastWheel.current = -Infinity;
    onStartGesture();
    setDragging(true);
    applyFromClientY(e.clientY);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (activePointerIdRef.current !== e.pointerId) return;
    pointerY.current = e.clientY;
    if (!frame.current) {
      frame.current = requestAnimationFrame(() => {
        frame.current = 0;
        applyFromClientY(pointerY.current);
      });
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (activePointerIdRef.current !== e.pointerId) return;
    if (frame.current) {
      cancelAnimationFrame(frame.current);
      frame.current = 0;
      applyFromClientY(pointerY.current);
    }
    trackBounds.current = null;
    activePointerIdRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    setDragging(false);
    setRubberY(0);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.ctrlKey || e.metaKey) return;
    lastWheel.current = -Infinity;
    e.stopPropagation();
    const delta = spec.nudgeStep !== undefined
      ? spec.nudgeStep * (e.shiftKey ? 4 : 1)
      : e.shiftKey ? spec.step * 5 : spec.step * 2;
    if (e.key === 'ArrowUp' || e.key === 'ArrowRight') {
      e.preventDefault();
      onStartGesture();
      spec.onChange(quantize(spec.value + delta));
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') {
      e.preventDefault();
      onStartGesture();
      spec.onChange(quantize(spec.value - delta));
    } else if (e.key === 'Home') {
      e.preventDefault();
      onStartGesture();
      spec.onChange(spec.min);
    } else if (e.key === 'End') {
      e.preventDefault();
      onStartGesture();
      spec.onChange(spec.max);
    }
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if (!e.deltaY) return;
    if (e.timeStamp - lastWheel.current > 250) onStartGesture();
    lastWheel.current = e.timeStamp;
    const dir = e.deltaY < 0 ? 1 : -1;
    const step = spec.nudgeStep ?? (spec.max - spec.min) * 0.03;
    spec.onChange(quantize(spec.value + dir * step));
  };

  return (
    <div className={`${compact ? 'flex-1 min-w-0' : 'w-[var(--ui-slider-wide-column)]'} ui-slider-column flex flex-col items-center select-none`}>
      <motion.div
        ref={trackRef}
        role="slider"
        tabIndex={0}
        aria-label={spec.ariaLabel ?? spec.label.replace('\n', ' ')}
        aria-orientation="vertical"
        aria-valuemin={spec.min}
        aria-valuemax={spec.max}
        aria-valuenow={Number(clamped.toFixed(2))}
        aria-valuetext={valueText}
        title={`${spec.label.replace('\n', ' ')}: ${valueText} (double-click to reset)`}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onLostPointerCapture={handlePointerUp}
        onDoubleClick={(e) => {
          e.stopPropagation();
          lastWheel.current = -Infinity;
          onStartGesture();
          spec.onChange(spec.defaultValue);
        }}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onKeyDown={handleKeyDown}
        onWheel={handleWheel}
        animate={{ y: rubberY }}
        transition={dragging ? { duration: 0 } : SNAP_TAP}
        style={{
          width: trackW,
          height: trackH,
          backgroundColor: trackMid,
        }}
        className="ui-slider relative rounded-full cursor-ns-resize touch-none"
      >
        <motion.div
          animate={{ scale: dragging ? 1.07 : 1 }}
          transition={SNAP_TAP}
          style={{
            width: knobSize,
            height: knobSize,
            top: knobTop,
            left: trackPad,
            backgroundColor: accentLight,
            color: panelDark,
          }}
          className="pointer-events-none absolute rounded-full flex items-center justify-center"
        >
          {(dragging || focused || (spec.unit && clamped !== spec.defaultValue)) && (
            <span className="ui-type-handle text-center font-medium font-ui tabular-nums-strict tracking-[-0.02em]">
              {formatted}
              {spec.unit && <span className="block">{spec.unit}</span>}
            </span>
          )}
        </motion.div>
      </motion.div>

      <span
        style={{ color: accentLight }}
        className="mt-[var(--ui-slider-label-gap)] text-center font-ui ui-type-caption whitespace-pre-line"
      >
        {spec.label}
      </span>
    </div>
  );
};

