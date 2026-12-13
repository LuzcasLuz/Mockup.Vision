import React, { forwardRef } from 'react';
import { motion, useReducedMotion } from 'motion/react';
import { designTokens } from '../../design/tokens';
import { MATCH_CUT_IN, MATCH_CUT_OUT, DRAWER_CURVE } from '../motionConfig';
import type { SceneMiniPalette } from '../../engine/paletteUtils';

type PanelProps = React.ComponentProps<typeof motion.div> & {
  palette?: SceneMiniPalette;
  tone?: 'light' | 'dark';
  compact?: boolean;
  notice?: boolean;
  transparent?: boolean;
  presentation?: 'popover' | 'sheet' | 'tray';
};
export const SurfacePanel = forwardRef<HTMLDivElement, PanelProps>(function SurfacePanel({ palette, tone = 'dark', compact, notice, transparent, presentation = 'popover', className = '', style, ...props }, ref) {
  const reduced = useReducedMotion();
  const light = tone === 'light';
  const theme = palette ? {
    '--ui-surface': light ? palette.accent : palette.panelDark,
    '--ui-track': light ? palette.accentSoft : palette.surfaceMid,
    '--ui-ink': light ? palette.panelDark : palette.accent,
    '--ui-soft': light ? palette.surfaceMid : palette.accentSoft,
  } as React.CSSProperties : {};
  const animation = presentation === 'tray' ? {} : presentation === 'sheet'
    ? { initial: reduced ? false as const : { y: '100%' }, animate: { y: 0 }, exit: { y: '100%' }, transition: DRAWER_CURVE }
    : { initial: { y: designTokens.motion.panel.enterOffset, opacity: 0, scale: designTokens.motion.panel.scale }, animate: { y: 0, opacity: 1, scale: 1, transition: MATCH_CUT_IN }, exit: { y: designTokens.motion.panel.exitOffset, opacity: 0, scale: designTokens.motion.panel.scale, transition: MATCH_CUT_OUT } };
  return <motion.div {...animation} ref={ref} className={`ui-panel ${className}`} data-tone={tone} data-compact={compact} data-notice={notice} data-transparent={transparent} style={{ ...theme, ...style }} {...props} />;
});

type ButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement> & {
  active?: boolean;
  primary?: boolean;
  tone?: 'light' | 'dark';
  size?: 'control' | 'icon' | 'trigger' | 'compact';
};
export const PillButton = forwardRef<HTMLButtonElement, ButtonProps>(function PillButton({ active, primary, tone, size = 'control', className = '', type = 'button', ...props }, ref) {
  return <button ref={ref} type={type} className={`ui-pill btn-tactile ${className}`} data-active={active} data-primary={primary} data-tone={tone} data-size={size} {...props} />;
});
export const IconButton = forwardRef<HTMLButtonElement, ButtonProps>(function IconButton(props, ref) { return <PillButton ref={ref} {...props} size={props.size ?? 'icon'} />; });
export const TextField = forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement> & { tone?: 'light' | 'dark' }>(function TextField({ className = '', tone, ...props }, ref) { return <input ref={ref} className={`ui-field ${className}`} data-tone={tone} {...props} />; });

export function Toggle({ label, checked, onCheckedChange, disabled }: {
  label: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <PillButton className="ui-toggle" role="switch" aria-checked={checked}
      disabled={disabled} onClick={() => onCheckedChange(!checked)}>
      {label}
      <span className="ui-toggle-track" aria-hidden="true" />
    </PillButton>
  );
}

export function SegmentedControl<T extends string | number>({ options, value, onChange, disabled, label }: {
  options: readonly { value: T; label: React.ReactNode; disabled?: boolean }[];
  value: T; onChange: (value: T) => void; disabled?: boolean; label?: string;
}) {
  return <div role="group" aria-label={label} className="ui-segment" style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}>
    {options.map((option) => <PillButton key={option.value} active={value === option.value} aria-pressed={value === option.value} disabled={disabled || option.disabled} onClick={() => onChange(option.value)}>{option.label}</PillButton>)}
  </div>;
}
