import { designTokens } from '../design/tokens';
import { useLayoutEffect, useState, type RefObject } from 'react';

/** Measure inside the reserved toolbar and safe-area padding, or use the full panel for the desktop photo. */
export function useStudioSize(ref: RefObject<HTMLDivElement | null>, contentBox = true) {
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = (content?: DOMRectReadOnly) => {
      let w = el.clientWidth;
      let h = el.clientHeight;
      if (contentBox) {
        if (content) {
          w = content.width;
          h = content.height;
        } else {
          const css = getComputedStyle(el);
          w -= parseFloat(css.paddingLeft) + parseFloat(css.paddingRight);
          h -= parseFloat(css.paddingTop) + parseFloat(css.paddingBottom);
        }
      }
      if (w > 0 && h > 0) setSize(prev => prev.w === w && prev.h === h ? prev : { w, h });
    };
    measure();
    const observer = new ResizeObserver(([entry]) => measure(entry.contentRect));
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, contentBox]);
  return size;
}

export type Stage = { w: number; h: number };
export const galleryPeek = .09;

// The preview and the editable canvas must land on the same pixels after a swipe.
export function fitFrame(stage: Stage, mobile: boolean, aspect: number, transparent: boolean, cropping = false, carousel = false) {
  const { control, layout: { controls }, space } = designTokens;
  const side = carousel
    ? Math.max(control.icon, stage.w * galleryPeek) + space[4]
    : Math.max(space[8], stage.w * (transparent ? .04 : .06));
  const margin = (cropping ? controls.popover : controls.inset) + control.icon + space[4];
  // Mobile already measures inside its toolbar and carousel insets.
  const w = mobile ? stage.w : Math.max(80, stage.w - 2 * side);
  const h = mobile ? stage.h : Math.max(80, Math.min(stage.h * (transparent ? .89 : .85), stage.h - 2 * margin));
  const pixels = (n: number) => Math.max(48, Math.round(n));
  if (w / Math.max(1, h) > aspect) return { width: pixels(pixels(h) * aspect), height: pixels(h) };
  return { width: pixels(w), height: pixels(pixels(w) / Math.max(.05, aspect)) };
}
