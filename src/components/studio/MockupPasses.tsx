import { useEffect, useRef, useState } from 'react';
import { useReducedMotion } from 'motion/react';
import { designTokens } from '../../design/tokens';
import { getActiveSceneViewRect } from '../../engine/cutoutUtils';
import type { MapKey, MockupScene } from '../../types/mockup';

type Pass = { kind: MapKey; blob: Blob };
type Rect = [number, number, number, number];
const { enter, easeInOut } = designTokens.motion;
const wipe = { duration: enter * 1000, easing: `cubic-bezier(${easeInOut.join(',')})` };

// The animation owns only small display buffers. Never draw into the WebGL
// canvas, edit an alpha channel in the project, or read back the full master.
async function reveal(host: HTMLDivElement, pass: Pass, rect: Rect, signal: AbortSignal) {
  const bitmap = await createImageBitmap(pass.blob).catch(() => null);
  if (!bitmap) return;
  const canvas = document.createElement('canvas');
  try {
    if (signal.aborted) return;
    const [x, y, w, h] = rect;
    const width = bitmap.width * w, height = bitmap.height * h;
    const scale = Math.min(1, 1440 / Math.max(width, height));
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(bitmap, x * bitmap.width, y * bitmap.height, width, height, 0, 0, canvas.width, canvas.height);
    if (pass.kind === 'mask' || pass.kind === 'cutout') {
      ctx.globalCompositeOperation = 'source-in';
      ctx.fillStyle = '#f5f5f5';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
  } finally {
    bitmap.close();
  }
  canvas.dataset.pass = pass.kind;
  canvas.className = 'absolute inset-0 size-full bg-[#161616]';
  const previous = host.lastElementChild;
  host.append(canvas);
  const animation = canvas.animate({ clipPath: ['inset(0 100% 0 0)', 'inset(0 0% 0 0)'] }, wipe);
  await animation.finished.catch(() => {});
  previous?.remove();
}

// One pass breakdown per project opening. Once the actual GPU frame is ready,
// reveal it in the same crop. Editing or navigating interrupts immediately.
export function OpeningPasses({ scene, ready, interrupted }: {
  scene: MockupScene; ready: boolean; interrupted: boolean;
}) {
  const reduced = useReducedMotion();
  const overlay = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const [opening, setOpening] = useState(() => {
    const l = scene.layers;
    const passes: Pass[] = [];
    if (l.depthBlob) passes.push({ kind: 'depth', blob: l.depthBlob });
    if (l.normalsBlob) passes.push({ kind: 'normals', blob: l.normalsBlob });
    passes.push({ kind: 'mask', blob: l.perception?.maps.mask ?? l.maskBlob });
    passes.push({ kind: 'white', blob: l.perception?.template ? l.masterBlob : l.perception?.maps.white ?? l.whitePlateBlob });
    return { id: scene.id, rect: getActiveSceneViewRect(scene), passes };
  });
  const [done, setDone] = useState(false);
  const stop = interrupted || scene.id !== opening.id;
  useEffect(() => {
    if (done) return;
    const finish = () => {
      setDone(true);
      setOpening(initial => ({ ...initial, passes: [] }));
    };
    if (stop || (ready && reduced)) { finish(); return; }
    const controller = new AbortController();
    const { signal } = controller;
    for (const event of ['pointerdown', 'wheel', 'keydown', 'dragenter']) {
      window.addEventListener(event, finish, { signal, passive: true, capture: true });
    }
    const el = overlay.current, stack = host.current;
    if (ready && el && stack) {
      const play = async () => {
        for (const pass of opening.passes) {
          if (signal.aborted) return;
          await reveal(stack, pass, opening.rect, signal);
          if (signal.aborted) return;
          await new Promise(resolve => setTimeout(resolve, 65));
        }
        if (signal.aborted) return;
        await el.animate({ clipPath: ['inset(0 0 0 0%)', 'inset(0 0 0 100%)'] }, { ...wipe, fill: 'forwards' }).finished;
      };
      void play().catch(() => {}).finally(() => { if (!signal.aborted) finish(); });
    }
    return () => {
      controller.abort();
      stack?.replaceChildren();
      el?.getAnimations().forEach(a => a.cancel());
    };
  }, [opening, done, stop, ready, reduced]);

  if (stop || done) return null;
  const [x, y, w, h] = opening.rect;
  return <div ref={overlay} aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden">
    <img src={scene.layers.masterUrl} alt="" className="absolute max-w-none"
      style={{ left: -100*x/w+'%', top: -100*y/h+'%', width: 100/w+'%', height: 100/h+'%' }} />
    <div ref={host} className="absolute inset-0" />
  </div>;
}
