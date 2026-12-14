import { ResponsivePanel } from './ui/ResponsivePanel';
import { PillButton } from './ui/Controls';
import type { SceneMiniPalette } from '../engine/paletteUtils';
import { TARGET_RESOLUTIONS, type TargetResolution } from '../types/mockup';

export interface SelectionOption<T extends string> {
  value: T;
  label: string;
  sublabel?: string;
  /** Optional width/height ratio to render an exact proportional frame preview inside the tile */
  ratio?: number;
  /** Optional dashed "freeform" frame preview */
  dashed?: boolean;
  /** Optional small bold badge text (e.g. "4K" / "8K") when not an aspect ratio */
  badge?: string;
}

interface SelectionDeckProps<T extends string> {
  open: boolean;
  onClose: () => void;
  title?: string;
  options: SelectionOption<T>[];
  value: T;
  onSelect: (val: T) => void;
  /** Grid columns inside the expanded selection modal */
  columns?: 2 | 3 | 4;
  /** Horizontal alignment relative to trigger button */
  align?: 'left' | 'center' | 'right';
  /** Light Swiss monochrome (Create / SelectVariation) or OKLCH Studio tonal mini-palette */
  theme: 'light' | SceneMiniPalette;
  /** Optional width override class */
  widthClass?: string;
}

const resolutionOptions = TARGET_RESOLUTIONS.map(value => ({ value, label: value }));

export function ResolutionDeck(props: Pick<SelectionDeckProps<TargetResolution>, 'open' | 'onClose' | 'title' | 'value' | 'onSelect'>) {
  return <SelectionDeck {...props} options={resolutionOptions} columns={4} align="right" theme="light"
    widthClass="w-[clamp(248px,calc(58vw-156px),384px)]" />;
}

export function SelectionDeck<T extends string>({
  open,
  onClose,
  title,
  options,
  value,
  onSelect,
  columns = 3,
  align = 'left',
  theme,
  widthClass,
}: SelectionDeckProps<T>) {
  const isLight = theme === 'light';
  const alignClass =
    align === 'right'
      ? 'right-0'
      : align === 'center'
        ? 'left-1/2 -translate-x-1/2'
        : 'left-0';

  const origin =
    align === 'right' ? 'bottom right' : align === 'center' ? 'bottom center' : 'bottom left';

  const gridColsClass =
    columns === 4 ? 'grid-cols-4' : columns === 2 ? 'grid-cols-2' : 'grid-cols-3';

  const defaultWidth =
    columns === 4
      ? 'w-[min(var(--ui-panel-wide-width),calc(100vw-24px))]'
      : columns === 2
        ? 'w-[min(var(--ui-panel-width),calc(100vw-24px))]'
        : 'w-[min(var(--ui-panel-width),calc(100vw-24px))]';

  const label = title || 'Selection options';
  return (
    <ResponsivePanel open={open} onDismiss={onClose} label={label} trayTitle={label}
      trayClassName="mobile-options" tone={isLight ? 'light' : 'dark'} palette={isLight ? undefined : theme}
      desktop={{
        transparent: true,
        role: 'presentation',
        style: { transformOrigin: origin },
        className: `absolute bottom-[calc(100%+12px)] ${alignClass} z-40 ${widthClass || defaultWidth} rounded-[var(--ui-radius-panel)] p-0 select-none font-ui`,
      }}>
      <div role="listbox" aria-label={label} className={`grid ${gridColsClass} gap-[var(--ui-space-2)]`}>
        {options.map((opt) => {
          const selected = opt.value === value;
          return (
            <PillButton
              key={opt.value}
              type="button"
              tone={isLight ? 'light' : undefined}
              active={selected}
              role="option"
              aria-selected={selected}
              onClick={() => {
                onSelect(opt.value);
                onClose();
              }}
              className={`btn-tactile w-full flex items-center justify-center cursor-pointer ${
                selected ? '' : isLight ? 'hover:bg-[#e5e5e5]' : 'hover:brightness-110'
              }`}
            >
              <span className="font-display ui-type-choice leading-none tracking-[-0.025em]">{opt.badge || opt.label}</span>
            </PillButton>
          );
        })}
      </div>
    </ResponsivePanel>
  );
}
