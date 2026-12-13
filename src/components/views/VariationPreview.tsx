import { useLayoutEffect, useRef, type MouseEventHandler } from 'react';
import { designTokens } from '../../design/tokens';
import type { VariationTile } from '../../types/mockup';
import { Icon } from '../Icons';
import { IconButton } from '../ui/Controls';

export type ZoomSource = { tile: VariationTile; origin: HTMLElement; keyboard: boolean };
type Selection = { order: number; onToggle: (id: number) => void };

export function VariationCard({ tile, order, copy, expanded, onToggle, onZoom }: Selection & {
  tile: VariationTile;
  copy?: boolean;
  expanded?: boolean;
  onZoom: MouseEventHandler<HTMLButtonElement>;
}) {
  const Tile = copy ? 'div' : 'button';
  return (
    <div className="variation-card relative w-full h-full">
      <Tile type={copy ? undefined : 'button'} aria-label={copy ? undefined : `Variation ${tile.id}`}
        aria-pressed={copy ? undefined : order >= 0} data-selected={order >= 0}
        onClick={() => onToggle(tile.id)}
        className="variation-tile relative block w-full h-full cursor-pointer rounded-[var(--ui-radius-canvas)]">
        <img src={tile.url} alt="" draggable={false} className="pointer-events-none w-full h-full rounded-[inherit] object-cover" />
        <span aria-hidden="true" className="variation-circle pointer-events-none absolute top-3 right-3 grid place-items-center rounded-full font-ui ui-type-body tabular-nums">
          {order >= 0 && order + 1}
        </span>
      </Tile>
      <IconButton className="variation-lens absolute top-1 left-1" tabIndex={copy ? -1 : undefined}
        aria-label={expanded ? 'Close zoom' : `Zoom variation ${tile.id}`}
        aria-haspopup={expanded ? undefined : 'dialog'} onClick={onZoom}>
        <Icon name={expanded ? 'close' : 'zoom'} />
      </IconButton>
    </div>
  );
}

function transformBetween(from: DOMRect, to: DOMRect, scale: number) {
  const x = from.left - to.left + (from.width - to.width) / 2;
  const y = from.top - to.top + (from.height - to.height) / 2;
  return `translate3d(${x}px, ${y}px, 0) scale(${scale})`;
}

function animatePreview(root: HTMLDialogElement, origin: HTMLElement, closing: boolean) {
  const { motion, radius } = designTokens;
  const options: KeyframeAnimationOptions = {
    easing: `cubic-bezier(${motion.easeOut})`,
    duration: (closing ? motion.exit : motion.enter) * 1000,
    fill: closing ? 'both' : 'backwards',
  };
  const play = (element: Element, small: Keyframe, large: Keyframe) =>
    element.animate(closing ? [large, small] : [small, large], options);
  const from = origin.getBoundingClientRect();
  const offscreen = from.right <= 0 || from.bottom <= 0 || from.left >= innerWidth || from.top >= innerHeight;
  if (offscreen || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    return [play(root, { opacity: 0 }, { opacity: 1 })];
  }

  // Match object-cover at the thumbnail, then reveal the full photo. Only the
  // crop changes aspect ratio, even when a wide photo starts in a tall cell.
  const image = root.querySelector('img')!;
  const to = image.getBoundingClientRect();
  const scale = Math.max(from.width / to.width, from.height / to.height);
  const photo = play(image, { transform: transformBetween(from, to, scale) }, { transform: 'none' });

  // Clip the stationary card in screen pixels so its edges and controls travel
  // together. Negative insets allow a thumbnail outside the enlarged frame.
  const inset = [from.top - to.top, to.right - from.right, to.bottom - from.bottom, from.left - to.left];
  const corner = radius.canvas * from.width / origin.offsetWidth;
  const crop = play(root.querySelector('.variation-card')!, {
    clipPath: `inset(${inset.join('px ')}px round ${corner}px)`,
  }, { clipPath: `inset(0px round ${radius.canvas}px)` });

  // The controls follow the visible corners independently of the photo crop.
  const controls = ['.variation-circle', '.variation-lens'].map(selector => {
    const start = origin.querySelector(selector)!.getBoundingClientRect();
    const element = root.querySelector(selector)!;
    const end = element.getBoundingClientRect();
    return play(element, { transform: transformBetween(start, end, start.width / end.width) }, { transform: 'none' });
  });
  const scrim = play(root.querySelector('.variation-scrim')!, { opacity: 0 }, { opacity: 1 });
  return [photo, crop, ...controls, scrim];
}

export function VariationZoom({ source, order, onToggle, onClose }: Selection & {
  source: ZoomSource;
  onClose: () => void;
}) {
  const { tile, origin, keyboard } = source;
  const dialog = useRef<HTMLDialogElement>(null);
  const animations = useRef<Animation[]>([]);
  const aspect = tile.width / tile.height;

  useLayoutEffect(() => {
    const root = dialog.current!;
    root.showModal();
    if (!keyboard) animations.current = animatePreview(root, origin, false);
    origin.style.visibility = 'hidden';
    return () => {
      animations.current.forEach(animation => animation.cancel());
      origin.style.removeProperty('visibility');
      root.close();
    };
  }, [origin, keyboard]);

  function dismiss(instant: boolean) {
    const root = dialog.current!;
    if (instant) return onClose();
    if (root.dataset.closing) return;
    root.dataset.closing = 'true';
    if (animations.current[0]?.playState === 'running') {
      animations.current.forEach(animation => animation.reverse());
    } else {
      animations.current = animatePreview(root, origin, true);
    }
    animations.current[0].onfinish = onClose;
  }

  return (
    <dialog ref={dialog} className="tray-root variation-zoom" aria-label={`Zoomed variation ${tile.id}`}
      onCancel={e => { e.preventDefault(); dismiss(true); }}>
      <div aria-hidden="true" className="variation-scrim absolute inset-0" onClick={() => dismiss(false)} />
      <div className="relative" style={{ aspectRatio: aspect, width: `min(100cqw, ${100 * aspect}cqh)` }}>
        <VariationCard tile={tile} expanded order={order} onToggle={onToggle} onZoom={e => dismiss(!e.detail)} />
      </div>
    </dialog>
  );
}
