import { boardAspect } from './placements';
import { designTokens } from '../design/tokens';
import type { MockupScene, MockupSurface } from '../types/mockup';

export interface CanvasSpec3x {
  surfaceId: number;
  surfaceLabel: string;
  aspectRatio: number;
  aspectLabel: string;
  width1x: number;
  height1x: number;
  width3x: number;
  height3x: number;
}

const KNOWN_RATIOS: Array<{ ratio: number; label: string }> = [
  { ratio: 1, label: '1:1' },
  { ratio: 4 / 3, label: '4:3' },
  { ratio: 3 / 4, label: '3:4' },
  { ratio: 4 / 5, label: '4:5' },
  { ratio: 5 / 4, label: '5:4' },
  { ratio: 16 / 9, label: '16:9' },
  { ratio: 9 / 16, label: '9:16' },
  { ratio: 16 / 10, label: '16:10' },
  { ratio: 3 / 2, label: '3:2' },
  { ratio: 2 / 3, label: '2:3' },
];

function formatAspectLabel(aspect: number): string {
  for (const k of KNOWN_RATIOS) {
    if (Math.abs(aspect - k.ratio) / k.ratio < 0.035) {
      return k.label;
    }
  }
  return aspect >= 1 ? `${aspect.toFixed(2)}:1` : `1:${(1 / aspect).toFixed(2)}`;
}

/**
 * Computes exact recommended canvas dimensions for a mockup surface at >= 3x resolution,
 * locked faithfully to the surface's physical aspect ratio and native master pixel density.
 */
export function computeCanvasSpec3x(scene: MockupScene, surface: MockupSurface): CanvasSpec3x {
  const mw = Math.max(1, scene.masterWidth);
  const mh = Math.max(1, scene.masterHeight);
  const [tl, tr, br, bl] = surface.corners;

  const topPx = Math.hypot((tr.x - tl.x) * mw, (tr.y - tl.y) * mh);
  const bottomPx = Math.hypot((br.x - bl.x) * mw, (br.y - bl.y) * mh);
  const leftPx = Math.hypot((bl.x - tl.x) * mw, (bl.y - tl.y) * mh);
  const rightPx = Math.hypot((br.x - tr.x) * mw, (br.y - tr.y) * mh);
  const masterSurfLong = Math.max(topPx, bottomPx, leftPx, rightPx, 600);

  const aspect = boardAspect(surface.aspectRatio);

  // Crisp 1x design artboard (long edge 1000..1360px so 3x is 3000..4080px, staying within mobile Safari's 16.7MP canvas cap!)
  const baseLong1x = Math.min(1360, Math.max(1000, Math.ceil(masterSurfLong / 3 / 10) * 10));
  const width1x =
    aspect >= 1 ? baseLong1x : Math.max(100, Math.round((baseLong1x * aspect) / 2) * 2);
  const height1x =
    aspect >= 1 ? Math.max(100, Math.round(baseLong1x / aspect / 2) * 2) : baseLong1x;

  // Guaranteed >= 3x crisp high-resolution canvas dimensions
  const width3x = width1x * 3;
  const height3x = height1x * 3;

  return {
    surfaceId: surface.id,
    surfaceLabel: surface.label,
    aspectRatio: aspect,
    aspectLabel: formatAspectLabel(aspect),
    width1x,
    height1x,
    width3x,
    height3x,
  };
}

/**
 * Generates a pure, crisp checkerboard PNG at the exact 3x canvas dimensions with the
 * dimensions cleanly left-aligned in the bottom-left corner.
 */
export async function generateSampleCheckerboardPng(
  spec: CanvasSpec3x,
  opts?: { multiFace?: boolean }
): Promise<{ blob: Blob; filenameSuffix: string }> {
  const w = spec.width3x;
  const h = spec.height3x;

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Could not initialize canvas for sample image.');
  }

  // 1. Crisp square PNG-style gray & white checkerboard
  const minDim = Math.min(w, h);
  const cell = Math.max(32, Math.round(minDim / 20));
  ctx.fillStyle = '#f5f5f5';
  ctx.fillRect(0, 0, w, h);

  ctx.fillStyle = '#e3e3e3';
  const cols = Math.ceil(w / cell);
  const rows = Math.ceil(h / cell);
  for (let r = 0; r < rows; r++) {
    for (let c = (r % 2 === 0 ? 1 : 0); c < cols; c += 2) {
      ctx.fillRect(c * cell, r * cell, cell, cell);
    }
  }

  // 2. Clean dimensions left-aligned in the bottom-left corner
  const padX = Math.round(minDim * 0.055);
  const padY = Math.round(minDim * 0.052);
  const mainFontSize = Math.max(48, Math.round(minDim * 0.072));
  const subFontSize = Math.max(24, Math.round(mainFontSize * 0.42));
  const displayFont =
    designTokens.font.family;

  ctx.save();
  ctx.textAlign = 'left';
  ctx.textBaseline = 'bottom';

  // Subtle top kicker line ("3×" or "3× · 01")
  const kicker = opts?.multiFace ? `3×  ·  ${spec.surfaceLabel}` : '3×';
  ctx.font = `400 ${subFontSize}px ${displayFont}`;
  ctx.fillStyle = 'rgba(22, 22, 22, 0.48)';
  ctx.fillText(kicker, padX, h - padY - Math.round(mainFontSize * 1.06));

  // Primary exact pixel dimensions left-aligned at bottom-left
  ctx.font = `400 ${mainFontSize}px ${displayFont}`;
  ctx.fillStyle = '#161616';
  ctx.fillText(`${w} × ${h} px`, padX, h - padY);
  ctx.restore();

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('Failed to encode sample PNG.'))),
      'image/png'
    );
  });

  const facePart = opts?.multiFace ? `-face-${spec.surfaceLabel}` : '';
  return {
    blob,
    filenameSuffix: `sample${facePart}-${w}x${h}-3x.png`,
  };
}
