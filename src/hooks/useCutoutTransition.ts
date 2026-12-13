import { useLayoutEffect, useRef, type RefObject } from 'react';
import { designTokens } from '../design/tokens';
import type { MockupScene } from '../types/mockup';

type Rect = [number, number, number, number];
type Layer = { canvas: HTMLCanvasElement; rect: Rect; width: number; height: number };
const { tap, enter, exit, easeOut, cutEase } = designTokens.motion;
const curve = (values: readonly number[]) => `cubic-bezier(${values.join(',')})`;

// Only copy the preview, never the master. The live canvas remains available
// for rendering, hit testing and the loupe throughout the transition.
function snapshot(source: HTMLCanvasElement, rect: Rect): Layer | null {
  const width = source.clientWidth, height = source.clientHeight;
  if (!width || !height) return null;
  const canvas = document.createElement('canvas');
  const scale = Math.min(1, 1600 / Math.max(source.width, source.height));
  canvas.width = Math.max(1, Math.round(source.width * scale));
  canvas.height = Math.max(1, Math.round(source.height * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  canvas.className = 'absolute max-w-none';
  canvas.style.width = width + 'px';
  canvas.style.height = height + 'px';
  return { canvas, rect, width, height };
}

function animateLayers(photo: Layer, object: Layer, removing: boolean, reduced: boolean) {
  const bg = photo.canvas, fg = object.canvas;
  bg.style.borderRadius = 'var(--ui-radius-canvas)';
  if (reduced) {
    const opacity = removing ? [1, 0] : [0, 1];
    const fade = { duration: exit * 1000, easing: curve(easeOut), fill: 'both' as const };
    return [bg.animate({ opacity }, fade), fg.animate({ opacity: [...opacity].reverse() }, fade)];
  }

  // Project the tightly framed cutout into the original crop. Punch out the
  // same silhouette so lifting the subject never leaves a double exposure.
  const { width: w, height: h, rect: [cx, cy, cw, ch] } = photo;
  const [ox, oy, ow, oh] = object.rect;
  const left = (ox - cx) / cw * w, top = (oy - cy) / ch * h;
  const width = ow / cw * w, height = oh / ch * h;
  const x = left + (width - w) / 2, y = top + (height - h) / 2;
  const ctx = bg.getContext('2d')!;
  ctx.setTransform(bg.width / w, 0, 0, bg.height / h, 0, 0);
  ctx.globalCompositeOperation = 'destination-out';
  // Leave a pixel of overlap under antialiased edges.
  const bleed = Math.min(w / bg.width, width / 4, height / 4);
  ctx.drawImage(fg, left + bleed, top + bleed, width - 2 * bleed, height - 2 * bleed);
  bg.style.transformOrigin = `${w / 2 + x}px ${h / 2 + y}px`;

  // Reveal any edges outside the old crop only as the object leaves the photo.
  const inset = [-top / height, (left + width - w) / width, (top + height - h) / height, -left / width];
  const clip = 'inset(' + inset.map(v => Math.max(0, v) * 100 + '%').join(' ') + ')';
  const placed = `translate(${x}px, ${y}px) scale(${width / object.width}, ${height / object.height})`;
  const depth = Math.max(w, h);

  // A short counter-move, one fast throw and a softer landing. Reverse the
  // poses, but keep the same acceleration and damping in either direction.
  const duration = tap + enter + exit;
  const animate = (el: HTMLElement, poses: Keyframe[]) => {
    if (!removing) poses.reverse();
    const offsets = [0, tap / duration, (tap + enter) / duration, 1];
    return el.animate(poses.map((pose, i) => ({
      ...pose, offset: offsets[i], easing: curve(i === 2 ? easeOut : cutEase),
    })), { duration: duration * 1000, fill: 'both' });
  };
  return [
    animate(bg, [
      { transform: 'none', filter: 'blur(0px)', opacity: 1 },
      { transform: 'translateY(.7%) scale(.965) rotate(.45deg)', filter: 'blur(1.5px)', opacity: .96 },
      { transform: `perspective(${depth}px) rotateX(18deg) rotateY(-12deg) skewX(6deg) scale(.85, .74)`,
        filter: `blur(${Math.min(w, h) * .055}px)`, opacity: 0 },
      { opacity: 0 },
    ]),
    animate(fg, [
      { transform: placed, clipPath: clip },
      { transform: `${placed} translateY(1%) scale(.972) rotate(.45deg)`, clipPath: clip },
      { transform: 'translateY(-1.7%) scale(1.036) rotate(-.7deg)', clipPath: 'inset(0%)' },
      { transform: 'none', clipPath: 'inset(0%)' },
    ]),
  ];
}

// Run after the viewport's synchronous WebGL layout effect. Newly generated
// masks can take another render to upload, so hold the old view until ready.
export function useCutoutTransition({ canvasRef, frameRef, scene, rect, ready, failed, reduced }: {
  canvasRef: RefObject<HTMLCanvasElement | null>;
  frameRef: RefObject<HTMLDivElement | null>;
  scene: MockupScene | null;
  rect: Rect;
  ready: boolean;
  failed: boolean;
  reduced: boolean;
}) {
  const host = useRef<HTMLDivElement>(null);
  const pending = useRef<Layer | 'reverse' | null>(null);
  const playing = useRef<Animation[]>([]);
  const currentRect = useRef(rect);
  useLayoutEffect(() => { currentRect.current = rect; });

  function capture() {
    const canvas = canvasRef.current;
    if (!scene || !host.current || !canvas || canvas.style.visibility !== 'visible') return;
    if (playing.current.length) {
      pending.current = 'reverse';
      return;
    }
    const layer = snapshot(canvas, currentRect.current);
    if (!layer) return;
    if (!scene.transparentBg) layer.canvas.style.borderRadius = 'var(--ui-radius-canvas)';
    host.current.replaceChildren(layer.canvas);
    pending.current = layer;
  }

  function finish() {
    if (!playing.current.length && !pending.current) return;
    pending.current = null;
    for (const a of playing.current) {
      a.onfinish = null;
      a.cancel();
    }
    playing.current = [];
    host.current?.replaceChildren();
    if (frameRef.current) frameRef.current.style.opacity = '';
  }

  useLayoutEffect(() => {
    const frame = frameRef.current;
    frame?.addEventListener('pointerdown', finish, true);
    window.addEventListener('resize', finish);
    return () => {
      frame?.removeEventListener('pointerdown', finish, true);
      window.removeEventListener('resize', finish);
      finish();
    };
  }, [scene?.id, scene?.layers.masterBlob, reduced]);

  useLayoutEffect(() => {
    const before = pending.current;
    const frame = frameRef.current, canvas = canvasRef.current;
    if (!before || failed || !scene || !host.current || !frame || !canvas) return finish();
    if (!ready) return;
    if (before === 'reverse') {
      if (!playing.current[0]?.currentTime) return finish();
      pending.current = null;
      playing.current.forEach(a => a.reverse());
      return;
    }
    const after = snapshot(canvas, rect);
    if (!after) return finish();
    const [photo, object] = scene.transparentBg ? [before, after] : [after, before];
    host.current.replaceChildren(photo.canvas, object.canvas);
    playing.current = animateLayers(photo, object, !!scene.transparentBg, reduced);
    pending.current = null;
    frame.style.opacity = '0';
    playing.current[1].onfinish = finish;
  }, [scene, ready, failed]);
  return { host, capture };
}
