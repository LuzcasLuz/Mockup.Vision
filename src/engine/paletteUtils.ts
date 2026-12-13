import type { AmbientPalette } from '../types/mockup';

export interface SceneMiniPalette {
  /** Deep panel & modal surface (terracotta ref: #542012) */
  leftBg: string;
  /** Alias for modal / drawer background */
  panelDark: string;
  /** Warm mid-tone right Studio backdrop (terracotta ref: #812D16) */
  rightBg: string;
  /** Deep floating circular button fill on right panel (ref: #491B0E) */
  controlBg: string;
  /** Elevated tonal surface for Back button circle, slider tracks & modal inputs/cards (ref: #762F1C) */
  surfaceMid: string;
  /** Alias for vertical slider capsule track */
  trackMid: string;
  /** Hover fill for tonal surfaces & Back button */
  surfaceHover: string;
  /** Subtle tonal hairline border for modals & inputs */
  borderSubtle: string;
  /** Restrained editorial wordmark "Mockup Vision" & muted labels (ref: #A7614F) */
  wordmark: string;
  /** Softer tonal copy & inactive tab text inside modals */
  accentSoft: string;
  /** Luminous tonal icons, slider knobs, active button fill, modal CTAs & handles (ref: #EBA491) */
  accent: string;
  /** Alias for luminous accent */
  accentLight: string;
}

function parseHex(hex: string): [number, number, number] | null {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return null;
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null;
  return [r, g, b];
}

function toHex(r: number, g: number, b: number): string {
  const c = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return `#${c(r)}${c(g)}${c(b)}`;
}

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function linearToSrgb(c: number): number {
  const clamped = Math.max(0, Math.min(1, c));
  return clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
}

function hexToOklch(hex: string): { l: number; c: number; h: number } {
  const rgb = parseHex(hex);
  if (!rgb) return { l: 0.4, c: 0, h: 0 };
  const r = srgbToLinear(rgb[0] / 255);
  const g = srgbToLinear(rgb[1] / 255);
  const b = srgbToLinear(rgb[2] / 255);

  const l_ = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m_ = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s_ = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);

  const L = 0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_;
  const a = 1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_;
  const bk = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_;

  const C = Math.hypot(a, bk);
  const H = Math.atan2(bk, a);
  return { l: L, c: C, h: H };
}

function oklabToLinearRgb(L: number, a: number, b: number): [number, number, number] {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;

  const l3 = l_ * l_ * l_;
  const m3 = m_ * m_ * m_;
  const s3 = s_ * s_ * s_;

  return [
    4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3,
    -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3,
    -0.0041960863 * l3 - 0.7034186147 * m3 + 1.707614701 * s3,
  ];
}

function inGamut(r: number, g: number, b: number): boolean {
  return r >= -0.0005 && r <= 1.0005 && g >= -0.0005 && g <= 1.0005 && b >= -0.0005 && b <= 1.0005;
}

/**
 * Converts perceptual OKLCH to sRGB hex with exact hue-preserving chroma bisection
 * so every image hue (terracotta, cobalt, emerald, gold, violet, neutral) keeps rich,
 * editorial tonal harmony with zero hue shift or sRGB clipping muddiness.
 */
function oklchToHex(L: number, targetC: number, H: number): string {
  const cosH = Math.cos(H);
  const sinH = Math.sin(H);
  const clampedL = Math.max(0.05, Math.min(0.96, L));

  let [r, g, b] = oklabToLinearRgb(clampedL, targetC * cosH, targetC * sinH);
  if (!inGamut(r, g, b) && targetC > 1e-4) {
    let lo = 0;
    let hi = targetC;
    for (let iter = 0; iter < 12; iter++) {
      const mid = (lo + hi) * 0.5;
      const [mr, mg, mb] = oklabToLinearRgb(clampedL, mid * cosH, mid * sinH);
      if (inGamut(mr, mg, mb)) {
        lo = mid;
        r = mr;
        g = mg;
        b = mb;
      } else {
        hi = mid;
      }
    }
  }

  return toHex(linearToSrgb(r) * 255, linearToSrgb(g) * 255, linearToSrgb(b) * 255);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function mixHex(hexA: string, hexB: string, t: number): string {
  const a = parseHex(hexA);
  const b = parseHex(hexB);
  if (!a || !b) return hexA;
  const clamped = Math.max(0, Math.min(1, t));
  return toHex(
    a[0] + (b[0] - a[0]) * clamped,
    a[1] + (b[1] - a[1]) * clamped,
    a[2] + (b[2] - a[2]) * clamped
  );
}

/**
 * Builds a complete, cohesive editorial tonal mini-palette in pure perceptual OKLCH directly from
 * the image's extracted dominant hue & chroma.
 *
 * Calibrated directly against the terracotta palette:
 * - Restrained editorial contrast (never harsh pure white/black!)
 * - Preserves vibrant hue chroma all the way from deep panel (#542012) to luminous icons (#EBA491)
 * - Gracefully adapts neutral/monochrome scenes to crisp warm/cool architectural slate
 */
const palettes = new WeakMap<AmbientPalette, SceneMiniPalette>();

export function buildSceneMiniPalette(palette: AmbientPalette): SceneMiniPalette {
  const cached = palettes.get(palette);
  if (cached) return cached;
  const rightOklch = hexToOklch(palette.rightBg);
  const leftOklch = hexToOklch(palette.leftBg);
  const markOklch = hexToOklch(palette.wordmarkTint);

  // Pick the cleanest hue sample from the extracted image palette
  const bestSample =
    rightOklch.c >= leftOklch.c && rightOklch.c >= markOklch.c
      ? rightOklch
      : leftOklch.c >= markOklch.c
        ? leftOklch
        : markOklch;

  const H = bestSample.h;
  const rawC = Math.max(rightOklch.c, leftOklch.c * 1.15);

  // Smooth chromaticity weight: 0 = truly neutral monochrome scene, 1 = rich chromatic scene
  const chromT = Math.max(0, Math.min(1, (rawC - 0.014) / 0.055));

  // Normalize editorial chroma so muted photos still produce lush, unmistakable tonal palettes
  // matching the terracotta reference without ever becoming neon!
  const richC = Math.max(0.085, Math.min(0.138, rawC * 1.12));
  const baseC = lerp(rawC * 0.35, richC, chromT);

  const leftBg = oklchToHex(lerp(0.355, 0.305, chromT), baseC * 0.76, H);
  const rightBg = oklchToHex(lerp(0.615, 0.43, chromT), baseC * 1.0, H);
  const controlBg = oklchToHex(lerp(0.285, 0.268, chromT), baseC * 0.7, H);
  const surfaceMid = oklchToHex(lerp(0.435, 0.395, chromT), baseC * 0.9, H);
  const surfaceHover = oklchToHex(lerp(0.49, 0.445, chromT), baseC * 0.94, H);
  const borderSubtle = oklchToHex(lerp(0.54, 0.495, chromT), baseC * 0.74, H);
  const wordmark = oklchToHex(lerp(0.71, 0.575, chromT), baseC * 0.68, H);
  const accentSoft = oklchToHex(lerp(0.785, 0.678, chromT), baseC * 0.7, H);
  const accent = oklchToHex(lerp(0.855, 0.772, chromT), baseC * 0.72, H);

  const result = {
    leftBg,
    panelDark: leftBg,
    rightBg,
    controlBg,
    surfaceMid,
    trackMid: surfaceMid,
    surfaceHover,
    borderSubtle,
    wordmark,
    accentSoft,
    accent,
    accentLight: accent,
  };
  palettes.set(palette, result);
  return result;
}

/** Backwards-compatible alias returning the full SceneMiniPalette */
export function getSceneControlShades(palette: AmbientPalette): SceneMiniPalette {
  return buildSceneMiniPalette(palette);
}
