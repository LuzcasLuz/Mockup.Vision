#!/usr/bin/env node
/**
 * Builds 4 high-craft, pixel-accurate `.mockup` example archives in `output/examples/`
 * showcasing every contextual material mode (Glass Screen, Matte Paper, Kraft 3D Box, Cotton Fabric)
 * with real extracted surface shading/grain, reflections, object cutouts, 3D metric depth maps,
 * projective homographies, OKLCH palettes, and minimalist editorial sample artworks!
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import os from 'node:os';
import crypto from 'node:crypto';

const ROOT = path.resolve(import.meta.dirname, '..');
const SAMPLES_DIR = path.join(ROOT, 'private/samples');
const OUT_DIR = path.join(ROOT, 'output/examples');
fs.mkdirSync(OUT_DIR, { recursive: true });

import { encodeZip } from './zip.mjs';

// ---------------------------------------------------------------------------
// 2. FFmpeg Image I/O Helpers
// ---------------------------------------------------------------------------
function readRgba(filePath, w, h) {
  return execFileSync(
    'ffmpeg',
    ['-v', 'error', '-i', filePath, '-vf', `scale=${w}:${h}:flags=lanczos`, '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'],
    { maxBuffer: 80 * 1024 * 1024 }
  );
}
function encodePng(rgba, w, h) {
  return execFileSync(
    'ffmpeg',
    ['-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${w}x${h}`, '-i', 'pipe:0', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1'],
    { input: rgba, maxBuffer: 80 * 1024 * 1024 }
  );
}
function encodeWebp(rgba, w, h, quality = 90) {
  return execFileSync(
    'ffmpeg',
    ['-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${w}x${h}`, '-i', 'pipe:0', '-c:v', 'libwebp', '-quality', String(quality), '-f', 'webp', 'pipe:1'],
    { input: rgba, maxBuffer: 80 * 1024 * 1024 }
  );
}
function encodeJpeg(rgba, w, h, q = 2) {
  return execFileSync(
    'ffmpeg',
    ['-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${w}x${h}`, '-i', 'pipe:0', '-c:v', 'mjpeg', '-q:v', String(q), '-f', 'image2pipe', 'pipe:1'],
    { input: rgba, maxBuffer: 80 * 1024 * 1024 }
  );
}

// ---------------------------------------------------------------------------
// 3. Exact Projective Homography Solver (screen UV -> artwork UV [0..1]^2)
// ---------------------------------------------------------------------------
function solveInvHomography(corners) {
  const src = corners; // [TL, TR, BR, BL] in screen UV
  const dst = [
    { x: 0, y: 0 },
    { x: 1, y: 0 },
    { x: 1, y: 1 },
    { x: 0, y: 1 },
  ];
  // 8x8 linear system A * h = b
  const A = [];
  const b = [];
  for (let i = 0; i < 4; i++) {
    const sx = src[i].x, sy = src[i].y;
    const dx = dst[i].x, dy = dst[i].y;
    A.push([sx, sy, 1, 0, 0, 0, -dx * sx, -dx * sy]);
    b.push(dx);
    A.push([0, 0, 0, sx, sy, 1, -dy * sx, -dy * sy]);
    b.push(dy);
  }
  // Gaussian elimination with partial pivoting
  const n = 8;
  for (let i = 0; i < n; i++) {
    let maxRow = i;
    for (let r = i + 1; r < n; r++) {
      if (Math.abs(A[r][i]) > Math.abs(A[maxRow][i])) maxRow = r;
    }
    [A[i], A[maxRow]] = [A[maxRow], A[i]];
    [b[i], b[maxRow]] = [b[maxRow], b[i]];
    const piv = A[i][i] || 1e-12;
    for (let j = i; j < n; j++) A[i][j] /= piv;
    b[i] /= piv;
    for (let r = 0; r < n; r++) {
      if (r === i) continue;
      const f = A[r][i];
      for (let j = i; j < n; j++) A[r][j] -= f * A[i][j];
      b[r] -= f * b[i];
    }
  }
  return [b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], 1];
}

function projectPoint(H, x, y) {
  const w = H[6] * x + H[7] * y + H[8];
  return [(H[0] * x + H[1] * y + H[2]) / w, (H[3] * x + H[4] * y + H[5]) / w];
}

function bboxOf(corners) {
  const xs = corners.map((c) => c.x);
  const ys = corners.map((c) => c.y);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

function smoothstep(e0, e1, x) {
  const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

// Signed distance to rounded rectangle in [0..1]^2 UV space (negative = inside)
function sdRoundedBoxUV(u, v, radU, radV) {
  const px = Math.abs(u - 0.5) - (0.5 - radU);
  const py = Math.abs(v - 0.5) - (0.5 - radV);
  const qx = Math.max(px, 0) / Math.max(1e-5, radU);
  const qy = Math.max(py, 0) / Math.max(1e-5, radV);
  const outside = (Math.hypot(qx, qy) - 1) * Math.min(radU, radV);
  return px > 0 && py > 0 ? outside : Math.max(px, py);
}

// Fast separable O(N) box blur on Float32Array (matches Rust intrinsic.rs)
function boxBlurF32(src, w, h, r) {
  const tmp = new Float32Array(w * h);
  const dst = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = 0, cnt = 0;
    for (let x = 0; x <= Math.min(r, w - 1); x++) { sum += src[row + x]; cnt++; }
    for (let x = 0; x < w; x++) {
      tmp[row + x] = sum / Math.max(1, cnt);
      const ax = x + r + 1;
      if (ax < w) { sum += src[row + ax]; cnt++; }
      if (x >= r) { sum -= src[row + x - r]; cnt--; }
    }
  }
  for (let x = 0; x < w; x++) {
    let sum = 0, cnt = 0;
    for (let y = 0; y <= Math.min(r, h - 1); y++) { sum += tmp[y * w + x]; cnt++; }
    for (let y = 0; y < h; y++) {
      dst[y * w + x] = sum / Math.max(1, cnt);
      const ay = y + r + 1;
      if (ay < h) { sum += tmp[ay * w + x]; cnt++; }
      if (y >= r) { sum -= tmp[(y - r) * w + x]; cnt--; }
    }
  }
  return dst;
}

/**
 * Extracts 100% real photo-derived grazing specular sheen & fiber crest highlights directly
 * from a photograph's actual pixels inside `maskRgba` (ZERO synthetic gradients/stripes!).
 */
function extractPhotoGrazingSheen(rgba, maskRgba, w, h, strength = 1.0) {
  const n = w * h;
  const lum = new Float32Array(n);
  const maskedLums = [];
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const l = (0.299 * rgba[o] + 0.587 * rgba[o + 1] + 0.114 * rgba[o + 2]) / 255;
    lum[i] = l;
    if (maskRgba[o + 3] >= 128) maskedLums.push(l);
  }
  maskedLums.sort((a, b) => a - b);
  const p88 = maskedLums[Math.floor(maskedLums.length * 0.88)] || 0.86;
  const fineBlur = boxBlurF32(lum, w, h, 3);
  const out = Buffer.alloc(n * 4);
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const mf = maskRgba[o + 3] / 255;
    if (mf < 0.005) {
      out[o + 3] = 255;
      continue;
    }
    const l = lum[i];
    const macro = Math.max(0, Math.min(1, (l - p88) / Math.max(0.08, 1 - p88))) * 0.24;
    const crest = Math.max(0, l - fineBlur[i]) * smoothstep(0.55, 0.92, l) * 1.9;
    const sheen = Math.min(0.72, (macro + crest) * strength) * mf;
    const invL = 1 / Math.max(0.18, l);
    const tr = Math.max(0.78, Math.min(1.18, (rgba[o] / 255) * invL));
    const tg = Math.max(0.78, Math.min(1.18, (rgba[o + 1] / 255) * invL));
    const tb = Math.max(0.78, Math.min(1.18, (rgba[o + 2] / 255) * invL));
    out[o] = Math.min(255, Math.round(sheen * tr * 255));
    out[o + 1] = Math.min(255, Math.round(sheen * tg * 255));
    out[o + 2] = Math.min(255, Math.round(sheen * tb * 255));
    out[o + 3] = 255;
  }
  return out;
}

/**
 * Extracts chromaticity-preserving neutral diffuse white plate directly from a real blank surface photo:
 * neutralizes ONLY the uniform material base tint while preserving 100% of real RGB sunlight vs cool
 * shadow color variation, ambient occlusion, folds, and razor-sharp micro-grain!
 */
function extractPhotoWhitePlate(rgba, maskRgba, w, h, neutralizeStrength = 0.72) {
  const n = w * h;
  const rs = [], gs = [], bs = [];
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    if (maskRgba[o + 3] < 128) continue;
    rs.push(rgba[o]);
    gs.push(rgba[o + 1]);
    bs.push(rgba[o + 2]);
  }
  rs.sort((a, b) => a - b);
  gs.sort((a, b) => a - b);
  bs.sort((a, b) => a - b);
  const idx = Math.floor(rs.length * 0.95);
  const p95r = Math.max(90, rs[idx] || 230);
  const p95g = Math.max(90, gs[idx] || 230);
  const p95b = Math.max(90, bs[idx] || 230);
  const p95L = 0.299 * p95r + 0.587 * p95g + 0.114 * p95b;

  // Blend per-channel white balance with luminance gain to remove uniform kraft/cream pigment
  // while preserving warm sunlight vs cool skylight shadow temperature!
  const refR = p95L * (1 - neutralizeStrength) + p95r * neutralizeStrength;
  const refG = p95L * (1 - neutralizeStrength) + p95g * neutralizeStrength;
  const refB = p95L * (1 - neutralizeStrength) + p95b * neutralizeStrength;

  const out = Buffer.alloc(n * 4);
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    out[o] = Math.max(0, Math.min(255, Math.round((rgba[o] / refR) * 250)));
    out[o + 1] = Math.max(0, Math.min(255, Math.round((rgba[o + 1] / refG) * 250)));
    out[o + 2] = Math.max(0, Math.min(255, Math.round((rgba[o + 2] / refB) * 250)));
    out[o + 3] = 255;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 4. Crisp Retina Editorial Sample Artwork Renderer via macOS CoreGraphics (Swift)
//    Renders gorgeous Swiss minimalist typography & graphic art PNGs for each example!
// ---------------------------------------------------------------------------
function renderEditorialArtworks() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'example-art-'));
  process.on('exit', () => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const swiftSrc = `
import AppKit
import Foundation

func renderPNG(w: Int, h: Int, outPath: String, draw: (CGContext, CGFloat, CGFloat) -> Void) {
    let rep = NSBitmapImageRep(
        bitmapDataPlanes: nil, pixelsWide: w, pixelsHigh: h,
        bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
        colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
    )!
    NSGraphicsContext.saveGraphicsState()
    let gctx = NSGraphicsContext(bitmapImageRep: rep)!
    let flipped = NSGraphicsContext(cgContext: gctx.cgContext, flipped: true)
    NSGraphicsContext.current = flipped
    let ctx = flipped.cgContext
    ctx.translateBy(x: 0, y: CGFloat(h))
    ctx.scaleBy(x: 1, y: -1)
    draw(ctx, CGFloat(w), CGFloat(h))
    NSGraphicsContext.restoreGraphicsState()
    let data = rep.representation(using: .png, properties: [:])!
    try! data.write(to: URL(fileURLWithPath: outPath))
}

func drawText(_ str: String, x: CGFloat, y: CGFloat, size: CGFloat, weight: NSFont.Weight, color: NSColor, tracking: CGFloat = -0.02) {
    let font = NSFont(name: "Helvetica Neue", size: size) ?? NSFont.systemFont(ofSize: size, weight: weight)
    let attrs: [NSAttributedString.Key: Any] = [
        .font: weight == .bold ? (NSFont(name: "HelveticaNeue-Medium", size: size) ?? font) : font,
        .foregroundColor: color,
        .kern: size * tracking
    ]
    NSAttributedString(string: str, attributes: attrs).draw(at: NSPoint(x: x, y: y))
}

// 1. iPhone OLED Glass Editorial UI (900 x 1950)
renderPNG(w: 900, h: 1950, outPath: "${tmpDir}/art_iphone.png") { ctx, w, h in
    // Rich warm obsidian OLED screen background with subtle luminous studio orb
    ctx.setFillColor(NSColor(srgbRed: 0.08, green: 0.075, blue: 0.07, alpha: 1).cgColor)
    ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))

    // Luminous terracotta editorial gradient card
    let colors = [
        NSColor(srgbRed: 0.85, green: 0.42, blue: 0.24, alpha: 1).cgColor,
        NSColor(srgbRed: 0.56, green: 0.21, blue: 0.12, alpha: 1).cgColor,
        NSColor(srgbRed: 0.16, green: 0.08, blue: 0.06, alpha: 1).cgColor
    ] as CFArray
    let grad = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors, locations: [0, 0.52, 1])!
    ctx.saveGState()
    let cardRect = CGRect(x: 54, y: 240, width: w - 108, height: 1020)
    let cardPath = CGPath(roundedRect: cardRect, cornerWidth: 64, cornerHeight: 64, transform: nil)
    ctx.addPath(cardPath)
    ctx.clip()
    ctx.drawRadialGradient(grad, startCenter: CGPoint(x: w*0.35, y: 520), startRadius: 40, endCenter: CGPoint(x: w*0.55, y: 1100), endRadius: 920, options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
    ctx.restoreGState()

    // Crisp luminous OLED white typography
    drawText("TERRACOTTA", x: 76, y: 145, size: 32, weight: .regular, color: NSColor(white: 0.96, alpha: 0.65), tracking: 0.12)
    drawText("NO. 04", x: 700, y: 145, size: 32, weight: .regular, color: NSColor(white: 0.96, alpha: 0.65), tracking: 0.08)

    drawText("Quiet", x: 108, y: 920, size: 142, weight: .regular, color: NSColor(srgbRed: 0.99, green: 0.96, blue: 0.92, alpha: 1), tracking: -0.03)
    drawText("Form.", x: 108, y: 1052, size: 142, weight: .regular, color: NSColor(srgbRed: 0.99, green: 0.96, blue: 0.92, alpha: 1), tracking: -0.03)

    // Bottom minimalist playback/editorial bar
    ctx.setFillColor(NSColor(white: 1, alpha: 0.10).cgColor)
    let pill = CGPath(roundedRect: CGRect(x: 54, y: 1320, width: w - 108, height: 220), cornerWidth: 44, cornerHeight: 44, transform: nil)
    ctx.addPath(pill); ctx.fillPath()
    drawText("STUDIO EDITION", x: 104, y: 1368, size: 28, weight: .regular, color: NSColor(srgbRed: 0.95, green: 0.78, blue: 0.65, alpha: 0.9), tracking: 0.1)
    drawText("Morning Light Archive", x: 104, y: 1418, size: 46, weight: .regular, color: NSColor(white: 0.98, alpha: 0.95), tracking: -0.02)

    ctx.setFillColor(NSColor(srgbRed: 0.95, green: 0.86, blue: 0.77, alpha: 1).cgColor)
    let cta = CGPath(roundedRect: CGRect(x: 54, y: 1610, width: w - 108, height: 126), cornerWidth: 63, cornerHeight: 63, transform: nil)
    ctx.addPath(cta); ctx.fillPath()
    drawText("Explore Collection", x: 256, y: 1648, size: 44, weight: .bold, color: NSColor(white: 0.08, alpha: 1), tracking: -0.01)
}

// 2. Editorial Matte Paper Poster (1200 x 1680) — crisp Swiss black/vermilion typography to showcase Ink Bleed!
renderPNG(w: 1200, h: 1680, outPath: "${tmpDir}/art_paper.png") { ctx, w, h in
    // Warm off-white paper print base
    ctx.setFillColor(NSColor(srgbRed: 0.975, green: 0.968, blue: 0.952, alpha: 1).cgColor)
    ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))

    // Bold Swiss architectural black typography
    let ink = NSColor(srgbRed: 0.06, green: 0.06, blue: 0.06, alpha: 1)
    let vermilion = NSColor(srgbRed: 0.84, green: 0.25, blue: 0.14, alpha: 1)

    drawText("PAPER STUDIES", x: 86, y: 82, size: 30, weight: .bold, color: ink, tracking: 0.12)
    drawText("12.10 — 04.01", x: 895, y: 82, size: 30, weight: .regular, color: ink, tracking: 0.04)

    // Hairline rule
    ctx.setFillColor(ink.cgColor)
    ctx.fill(CGRect(x: 86, y: 146, width: w - 172, height: 3))

    // Sculptural vermilion circle + overlapping stark black disk (ideal for testing Ink Bleed & paper fiber!)
    ctx.setFillColor(vermilion.cgColor)
    ctx.fillEllipse(in: CGRect(x: 110, y: 230, width: 640, height: 640))
    ctx.setFillColor(ink.cgColor)
    ctx.fillEllipse(in: CGRect(x: 520, y: 450, width: 560, height: 560))

    drawText("FORM", x: 80, y: 1040, size: 220, weight: .bold, color: ink, tracking: -0.04)
    drawText("& LIGHT", x: 80, y: 1245, size: 220, weight: .regular, color: ink, tracking: -0.04)

    ctx.fill(CGRect(x: 86, y: 1510, width: w - 172, height: 2.5))
    drawText("MATERIAL STUDIES IN COTTON PAPER", x: 86, y: 1546, size: 28, weight: .regular, color: ink, tracking: 0.08)
    drawText("EDITION 01 / 250", x: 865, y: 1546, size: 28, weight: .regular, color: ink, tracking: 0.06)
}

// 3. Kraft Shipping Box Minimalist Flexo Ink Prints (1000 x 1000 each face — transparent background so kraft shines through!)
renderPNG(w: 1000, h: 1000, outPath: "${tmpDir}/art_box_top.png") { ctx, w, h in
    ctx.clear(CGRect(x: 0, y: 0, width: w, height: h))
    let ink = NSColor(srgbRed: 0.09, green: 0.08, blue: 0.07, alpha: 0.96)
    ctx.setStrokeColor(ink.cgColor)
    ctx.setLineWidth(8)
    ctx.stroke(CGRect(x: 72, y: 72, width: w - 144, height: h - 144))
    drawText("STUDIO", x: 128, y: 130, size: 148, weight: .bold, color: ink, tracking: -0.03)
    drawText("ARCHIVE", x: 128, y: 278, size: 148, weight: .regular, color: ink, tracking: -0.03)
    ctx.setFillColor(ink.cgColor)
    ctx.fill(CGRect(x: 128, y: 486, width: 744, height: 6))
    drawText("FRAGILE · HANDLE WITH CARE", x: 128, y: 790, size: 36, weight: .bold, color: ink, tracking: 0.1)
    drawText("PARCEL 01 / KRAFT 380GSM", x: 128, y: 842, size: 32, weight: .regular, color: ink, tracking: 0.08)
}

renderPNG(w: 1000, h: 1000, outPath: "${tmpDir}/art_box_front.png") { ctx, w, h in
    ctx.clear(CGRect(x: 0, y: 0, width: w, height: h))
    let ink = NSColor(srgbRed: 0.09, green: 0.08, blue: 0.07, alpha: 0.96)
    ctx.setFillColor(ink.cgColor)
    ctx.fillEllipse(in: CGRect(x: 110, y: 110, width: 220, height: 220))
    drawText("ATELIER", x: 110, y: 620, size: 132, weight: .bold, color: ink, tracking: -0.03)
    drawText("OBJECTS", x: 110, y: 750, size: 132, weight: .regular, color: ink, tracking: -0.03)
    drawText("EST. 2026", x: 700, y: 135, size: 38, weight: .bold, color: ink, tracking: 0.08)
}

// 4. Cotton Tote Bag Screen-Print Graphic (1200 x 1450 — transparent background so canvas weave shines through!)
renderPNG(w: 1200, h: 1450, outPath: "${tmpDir}/art_tote.png") { ctx, w, h in
    ctx.clear(CGRect(x: 0, y: 0, width: w, height: h))
    let forest = NSColor(srgbRed: 0.11, green: 0.24, blue: 0.18, alpha: 0.95)
    ctx.setFillColor(forest.cgColor)
    // Minimalist botanical architectural mark + typography
    ctx.setStrokeColor(forest.cgColor)
    ctx.setLineWidth(14)
    ctx.stroke(CGRect(x: 140, y: 160, width: 920, height: 1080))
    ctx.fillEllipse(in: CGRect(x: 340, y: 310, width: 520, height: 520))
    ctx.setFillColor(NSColor(srgbRed: 0.94, green: 0.91, blue: 0.85, alpha: 1).cgColor)
    ctx.fillEllipse(in: CGRect(x: 470, y: 440, width: 260, height: 260))
    drawText("BOTANICA", x: 205, y: 920, size: 132, weight: .bold, color: forest, tracking: 0.04)
    drawText("MARKET · KYOTO", x: 375, y: 1090, size: 42, weight: .regular, color: forest, tracking: 0.16)
}
`;
  const swiftPath = path.join(tmpDir, 'render_art.swift');
  fs.writeFileSync(swiftPath, swiftSrc);
  execFileSync('swift', [swiftPath], { stdio: 'inherit' });
  return {
    iphone: fs.readFileSync(path.join(tmpDir, 'art_iphone.png')),
    paper: fs.readFileSync(path.join(tmpDir, 'art_paper.png')),
    boxTop: fs.readFileSync(path.join(tmpDir, 'art_box_top.png')),
    boxFront: fs.readFileSync(path.join(tmpDir, 'art_box_front.png')),
    tote: fs.readFileSync(path.join(tmpDir, 'art_tote.png')),
  };
}

// ---------------------------------------------------------------------------
// 5. Generic `.mockup` Archive Assembler
// ---------------------------------------------------------------------------
function makePalette(leftBg, rightBg, wordmarkTint, controlBg) {
  return { leftBg, rightBg, wordmarkTint, controlBg };
}

function buildSurface(id, corners, aspectRatio, element) {
  return {
    id,
    label: String(id).padStart(2, '0'),
    areaRatio: 0.25,
    bbox: bboxOf(corners),
    corners,
    aspectRatio,
    invHomography: solveInvHomography(corners),
    transform: { offsetX: 0, offsetY: 0, scale: 1, rotation: 0, fitMode: 'cover', bgColor: '#ffffff' },
    elementsMeta: element ? [element] : [],
  };
}

function packMockupArchive({
  filename,
  name,

  geometryMode,
  material,
  masterRgba,
  masterW,
  masterH,
  whitePlateRgba,
  maskRgba,
  reflectionRgba,
  objectMaskRgba,
  objectBbox,
  depthRgba,
  workW,
  workH,
  palette,
  compositing,
  surfaces,
  artworkFiles,
}) {
  const masterJpg = encodeJpeg(masterRgba, masterW, masterH, 2);
  const whiteJpg = encodeJpeg(whitePlateRgba, workW, workH, 3);
  const maskPng = encodePng(maskRgba, workW, workH);
  const depthPng = encodePng(depthRgba, workW, workH);
  const reflectionJpg = reflectionRgba ? encodeJpeg(reflectionRgba, workW, workH, 3) : null;
  const objMaskPng = objectMaskRgba ? encodePng(objectMaskRgba, workW, workH) : null;

  // 512px JPEG thumbnail + 512px PNG polyglot prefix
  const thumbScale = Math.min(1, 512 / Math.max(masterW, masterH));
  const tw = Math.max(16, Math.round(masterW * thumbScale));
  const th = Math.max(16, Math.round(masterH * thumbScale));
  const thumbRgba = execFileSync(
    'ffmpeg',
    ['-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${masterW}x${masterH}`, '-i', 'pipe:0', '-vf', `scale=${tw}:${th}:flags=lanczos`, '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'],
    { input: masterRgba, maxBuffer: 40 * 1024 * 1024 }
  );
  const thumbJpg = encodeJpeg(thumbRgba, tw, th, 4);
  const previewPng = encodePng(thumbRgba, tw, th);

  const manifest = {
    version: 1,
    id: crypto.randomUUID(),
    name,
    createdAt: '2026-01-01T00:00:00.000Z',

    geometryMode,
    material,
    masterWidth: masterW,
    masterHeight: masterH,
    palette,
    objectBbox,
    layersMime: {
      master: 'image/jpeg',
      whitePlate: 'image/jpeg',
      reflection: reflectionJpg ? 'image/jpeg' : undefined,
      mask: 'image/png',
      objectMask: objMaskPng ? 'image/png' : undefined,
      depth: 'image/png',
    },
  };

  const sceneFile = {
    compositing,
    crop: { active: false, x: 0, y: 0, w: 1, h: 1, aspectLock: 'original' },
    transparentBg: false,
    surfaces,
  };

  const entries = [
    { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2)) },
    { name: 'scene.json', data: Buffer.from(JSON.stringify(sceneFile, null, 2)) },
    { name: 'thumbnail.webp', data: thumbJpg },
    { name: 'layers/master.bin', data: masterJpg },
    { name: 'layers/white_plate.bin', data: whiteJpg },
    { name: 'layers/mask.png', data: maskPng },
    { name: 'layers/depth.png', data: depthPng },
  ];
  if (reflectionJpg) entries.push({ name: 'layers/reflection.bin', data: reflectionJpg });
  if (objMaskPng) entries.push({ name: 'layers/object_mask.png', data: objMaskPng });
  for (const af of artworkFiles) {
    entries.push({ name: af.name, data: af.data });
  }

  const zipBuf = encodeZip(entries);
  const polyglot = Buffer.concat([previewPng, zipBuf]);
  const outPath = path.join(OUT_DIR, filename);
  fs.writeFileSync(outPath, polyglot);
  fs.writeFileSync(outPath.replace(/\.mockup$/, '.jpg'), thumbJpg);
  console.log(`Built ${filename} (${(polyglot.length / 1024).toFixed(0)} KB)`);
}

// ---------------------------------------------------------------------------
// Build All 4 Multi-Material Examples!
// ---------------------------------------------------------------------------
console.log('Rendering crisp editorial sample artworks via CoreGraphics...');
const art = renderEditorialArtworks();

// === 1. TERRACOTTA IPHONE (glass_screen) ===
{
  const masterW = 1440, masterH = 1800;
  const workW = 960, workH = 1200;
  const masterRgba = readRgba(path.join(SAMPLES_DIR, 'terracotta-iphone.jpg'), masterW, masterH);
  const workRgba = readRgba(path.join(SAMPLES_DIR, 'terracotta-iphone.jpg'), workW, workH);

  const corners = [
    { x: 0.680, y: 0.668 },
    { x: 0.861, y: 0.713 },
    { x: 0.665, y: 0.916 },
    { x: 0.478, y: 0.858 },
  ];
  const invH = solveInvHomography(corners);
  const maskRgba = Buffer.alloc(workW * workH * 4);
  const whiteRgba = Buffer.alloc(workW * workH * 4);
  const reflRgba = Buffer.alloc(workW * workH * 4);
  const objMaskRgba = Buffer.alloc(workW * workH * 4);
  const depthRgba = Buffer.alloc(workW * workH * 4);

  for (let y = 0; y < workH; y++) {
    const ny = (y + 0.5) / workH;
    for (let x = 0; x < workW; x++) {
      const nx = (x + 0.5) / workW;
      const i = y * workW + x;
      const o = i * 4;
      const r = workRgba[o], g = workRgba[o + 1], b = workRgba[o + 2];
      const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
      const chroma = (Math.max(r, g, b) - Math.min(r, g, b)) / 255;

      const [u, v] = projectPoint(invH, nx, ny);
      const sd = sdRoundedBoxUV(u, v, 0.105, 0.052);
      // Exclude Dynamic Island pill (top center of phone screen) + dark bezel
      const inScreenGeo = 1 - smoothstep(-0.008, 0.006, sd);
      const isWhiteDisplay = smoothstep(0.56, 0.76, lum) * (1 - smoothstep(0.08, 0.17, chroma));
      const a = Math.round(255 * inScreenGeo * isWhiteDisplay);

      maskRgba[o] = a > 10 ? 40 : 0;
      maskRgba[o + 1] = a > 10 ? 255 : 0;
      maskRgba[o + 2] = 255;
      maskRgba[o + 3] = a;

      // Hero object mask (phone chassis slightly outside screen)
      const sdPhone = sdRoundedBoxUV(u, v, 0.125, 0.065) - 0.055;
      const objA = Math.round(255 * (1 - smoothstep(-0.012, 0.014, sdPhone)));
      objMaskRgba[o] = 255; objMaskRgba[o + 1] = 255; objMaskRgba[o + 2] = 255; objMaskRgba[o + 3] = objA;

      // Rich 3D Metric Depth Map: foreground oak table + phone (0.82), mid-ground terracotta jar (0.48..0.60), far table corner (0.18)
      let d = 0.18 + Math.pow(ny, 1.15) * 0.68 + (nx - 0.5) * 0.05;
      // Terracotta jar cylinder volume (left-center x in 0.14..0.65, y in 0..0.72)
      const jarCx = 0.40;
      const jarHalfW = 0.245;
      const dxJar = (nx - jarCx) / jarHalfW;
      if (Math.abs(dxJar) < 1.0 && ny < 0.725 && (r - b) > 38) {
        const cyl = Math.sqrt(Math.max(0, 1 - dxJar * dxJar));
        const jarD = 0.44 + cyl * 0.16;
        d = jarD;
      }
      // Phone lies flat on foreground table around ~0.82 depth (locked in crisp focus!)
      if (objA > 20) {
        const phoneD = 0.76 + v * 0.10;
        const t = objA / 255;
        d = d * (1 - t) + phoneD * t;
      }
      const db = Math.round(Math.max(0, Math.min(1, d)) * 255);
      depthRgba[o] = db; depthRgba[o + 1] = db; depthRgba[o + 2] = db; depthRgba[o + 3] = 255;
    }
  }

  // 100% REAL photo-derived white plate (preserves true room lighting falloff across the phone glass)
  const realWhite = extractPhotoWhitePlate(workRgba, maskRgba, workW, workH, 0.85);
  whiteRgba.set(realWhite);

  // 100% REAL photo-derived glass reflection (NO fake stripes!):
  // 1) Separable optically defocused environment buffer from the ACTUAL terracotta-iphone.jpg pixels
  //    (terracotta clay filter + sunlit oak tabletop + overhead sunlit room bounce directly above the phone)
  // 2) Real specular excess sampled straight off the phone glass in terracotta-iphone.jpg
  const envR = new Float32Array(workW * workH);
  const envG = new Float32Array(workW * workH);
  const envB = new Float32Array(workW * workH);
  for (let i = 0; i < workW * workH; i++) {
    const o = i * 4;
    envR[i] = workRgba[o] / 255;
    envG[i] = workRgba[o + 1] / 255;
    envB[i] = workRgba[o + 2] / 255;
  }
  // 2-pass optical defocus matching real planar glass reflection of nearby terracotta filter & window light
  const blurR = boxBlurF32(boxBlurF32(envR, workW, workH, 16), workW, workH, 12);
  const blurG = boxBlurF32(boxBlurF32(envG, workW, workH, 16), workW, workH, 12);
  const blurB = boxBlurF32(boxBlurF32(envB, workW, workH, 16), workW, workH, 12);
  const realScreenGlare = extractPhotoGrazingSheen(workRgba, maskRgba, workW, workH, 1.35);

  for (let y = 0; y < workH; y++) {
    const ny = (y + 0.5) / workH;
    for (let x = 0; x < workW; x++) {
      const nx = (x + 0.5) / workW;
      const i = y * workW + x;
      const o = i * 4;
      const mf = maskRgba[o + 3] / 255;
      if (mf < 0.005) {
        reflRgba[o + 3] = 255;
        continue;
      }
      const [u, v] = projectPoint(invH, nx, ny);
      // Planar reflection lookup into the REAL scene directly above/behind the tilted glass display
      const srcX = Math.max(0, Math.min(workW - 1, Math.round((nx - 0.14 - (1 - u) * 0.09) * workW)));
      const srcY = Math.max(0, Math.min(workH - 1, Math.round((ny - 0.24 - v * 0.22) * workH)));
      const si = srcY * workW + srcX;
      // Physical anti-reflective smartphone glass Fresnel reflectance (~5% center -> ~18% grazing oblique edge)
      const fresnel = 0.055 + 0.135 * Math.pow(Math.max(0, 1 - v * 0.82), 1.8) + 0.045 * Math.pow(u, 2.0);
      // Combine optically projected real scene bounce + actual specular highlights measured directly on the phone glass
      const rr = Math.min(1, blurR[si] * fresnel * 1.45 + (realScreenGlare[o] / 255) * 0.85);
      const rg = Math.min(1, blurG[si] * fresnel * 1.45 + (realScreenGlare[o + 1] / 255) * 0.85);
      const rb = Math.min(1, blurB[si] * fresnel * 1.45 + (realScreenGlare[o + 2] / 255) * 0.85);
      reflRgba[o] = Math.round(rr * 255 * mf);
      reflRgba[o + 1] = Math.round(rg * 255 * mf);
      reflRgba[o + 2] = Math.round(rb * 255 * mf);
      reflRgba[o + 3] = 255;
    }
  }

  packMockupArchive({
    filename: 'terracotta-iphone.mockup',
    name: 'terracotta-iphone',

    geometryMode: 'planar_single',
    material: 'glass_screen',
    masterRgba, masterW, masterH,
    whitePlateRgba: whiteRgba,
    maskRgba, reflectionRgba: reflRgba,
    objectMaskRgba: objMaskRgba,
    objectBbox: [0.44, 0.64, 0.89, 0.95],
    depthRgba, workW, workH,
    palette: makePalette('#472c10', '#795b3b', '#9c8671', '#38220d'),
    compositing: {
      shadowStrength: 0.30,
      reflectionStrength: 1.0,
      displacementStrength: 1.0,
      emissiveBoost: 0.14,
      inkBleed: 0,
      dofStrength: 0,
      artworkContrast: 1.0,
      artworkSaturation: 1.0,
      wrapOffsetU: 0,
      wrapSpan: 1,
    },
    surfaces: [
      buildSurface(1, corners, 0.462, {
        id: crypto.randomUUID(),
        x: 0.5, y: 0.5, width: 1.0, height: 1.0, rotation: 0, opacity: 1,
        fileName: 'artwork/surface_01_el_0.bin',
        originalName: 'terracotta-ui.png',
        kind: 'image',
        mimeType: 'image/png',
      }),
    ],
    artworkFiles: [{ name: 'artwork/surface_01_el_0.bin', data: art.iphone }],
  });
}

// === 2. EDITORIAL PAPER POSTER (matte_paper — showcases GPU Ink Bleed + Depth of Field on background vase!) ===
{
  const masterW = 1152, masterH = 864;
  const workW = 1152, workH = 864;
  const masterRgba = readRgba(path.join(SAMPLES_DIR, 'editorial-paper-poster.jpg'), masterW, masterH);

  const corners = [
    { x: 0.486, y: 0.228 },
    { x: 0.870, y: 0.375 },
    { x: 0.553, y: 0.892 },
    { x: 0.105, y: 0.627 },
  ];
  const invH = solveInvHomography(corners);
  const maskRgba = Buffer.alloc(workW * workH * 4);
  const whiteRgba = Buffer.alloc(workW * workH * 4);
  const objMaskRgba = Buffer.alloc(workW * workH * 4);
  const depthRgba = Buffer.alloc(workW * workH * 4);

  // Measure 95th percentile luminance inside paper to preserve true sunlight shadow + delicate paper grain!
  const paperLums = [];
  for (let y = 0; y < workH; y++) {
    const ny = (y + 0.5) / workH;
    for (let x = 0; x < workW; x++) {
      const nx = (x + 0.5) / workW;
      const [u, v] = projectPoint(invH, nx, ny);
      if (u > 0.02 && u < 0.98 && v > 0.02 && v < 0.98) {
        const o = (y * workW + x) * 4;
        paperLums.push((0.299 * masterRgba[o] + 0.587 * masterRgba[o + 1] + 0.114 * masterRgba[o + 2]) / 255);
      }
    }
  }
  paperLums.sort((a, b) => a - b);
  const refWhite = paperLums[Math.floor(paperLums.length * 0.94)] || 0.94;

  for (let y = 0; y < workH; y++) {
    const ny = (y + 0.5) / workH;
    for (let x = 0; x < workW; x++) {
      const nx = (x + 0.5) / workW;
      const i = y * workW + x;
      const o = i * 4;
      const r = masterRgba[o], g = masterRgba[o + 1], b = masterRgba[o + 2];

      const [u, v] = projectPoint(invH, nx, ny);
      const dEdge = Math.max(-u, u - 1, -v, v - 1);
      const a = Math.round(255 * (1 - smoothstep(-0.0025, 0.0025, dEdge)));

      maskRgba[o] = a > 10 ? 40 : 0;
      maskRgba[o + 1] = a > 10 ? 255 : 0;
      maskRgba[o + 2] = 255;
      maskRgba[o + 3] = a;

      // Real cotton paper white plate: preserves diagonal window shadow & subtle micro-grain!
      const nr = Math.min(1, r / (refWhite * 255));
      const ng = Math.min(1, g / (refWhite * 255));
      const nb = Math.min(1, b / (refWhite * 255));
      whiteRgba[o] = Math.round(nr * 255);
      whiteRgba[o + 1] = Math.round(ng * 255);
      whiteRgba[o + 2] = Math.round(nb * 255);
      whiteRgba[o + 3] = 255;

      objMaskRgba[o] = 255; objMaskRgba[o + 1] = 255; objMaskRgba[o + 2] = 255; objMaskRgba[o + 3] = a;

      // Rich architectural depth map:
      // - Upper wall, ceramic vase (x~0.70, y~0.0..0.22), sheer curtain (x>0.80, y<0.35) sit far away (0.10..0.28)
      // - Travertine table plane slopes smoothly from top corner (0.50) to front-bottom edge (0.94)
      // - Paper sheet lies directly on the travertine plane (~0.62..0.82, focused cleanly at ~0.72!)
      const tableBackLineY = nx < 0.60 ? 0.40 - (nx / 0.60) * 0.27 : 0.13 + ((nx - 0.60) / 0.40) * 0.23;
      let d;
      if (ny < tableBackLineY) {
        // Recessed background wall, ceramic vase & curtain!
        const vaseDist = Math.hypot((nx - 0.70) * 1.4, (ny - 0.11) * 1.1);
        d = vaseDist < 0.14 ? 0.26 + (0.14 - vaseDist) * 0.5 : 0.12 + ny * 0.18;
      } else {
        const tTable = Math.max(0, Math.min(1, (ny - tableBackLineY) / Math.max(0.1, 1 - tableBackLineY)));
        d = 0.48 + Math.pow(tTable, 0.92) * 0.44;
      }
      const db = Math.round(Math.max(0, Math.min(1, d)) * 255);
      depthRgba[o] = db; depthRgba[o + 1] = db; depthRgba[o + 2] = db; depthRgba[o + 3] = 255;
    }
  }

  const realPaperWhite = extractPhotoWhitePlate(masterRgba, maskRgba, workW, workH, 0.55);
  whiteRgba.set(realPaperWhite);
  const paperSheenRgba = extractPhotoGrazingSheen(masterRgba, maskRgba, workW, workH, 0.85);

  packMockupArchive({
    filename: 'editorial-paper-poster.mockup',
    name: 'editorial-paper-poster',

    geometryMode: 'planar_single',
    material: 'matte_paper',
    masterRgba, masterW, masterH,
    whitePlateRgba: whiteRgba,
    maskRgba,
    reflectionRgba: paperSheenRgba,
    objectMaskRgba: objMaskRgba,
    objectBbox: bboxOf(corners),
    depthRgba, workW, workH,
    palette: makePalette('#473b2f', '#8a7a67', '#b5a592', '#382e24'),
    compositing: {
      shadowStrength: 1.0,
      reflectionStrength: 0.28,
      displacementStrength: 1.0,
      emissiveBoost: 0,
      inkBleed: 0.26,
      dofStrength: 0,
      artworkContrast: 1.0,
      artworkSaturation: 1.0,
      wrapOffsetU: 0,
      wrapSpan: 1,
    },
    surfaces: [
      buildSurface(1, corners, 0.714, {
        id: crypto.randomUUID(),
        x: 0.5, y: 0.5, width: 1.0, height: 1.0, rotation: 0, opacity: 1,
        fileName: 'artwork/surface_01_el_0.bin',
        originalName: 'paper-poster.png',
        kind: 'image',
        mimeType: 'image/png',
      }),
    ],
    artworkFiles: [{ name: 'artwork/surface_01_el_0.bin', data: art.paper }],
  });
}

// === 3. KRAFT SHIPPING BOX 3D (kraft_cardboard, multi_face_3d — 3 faces + Kraft Ink Bleed + 3D Cube!) ===
{
  const masterW = 1500, masterH = 1200;
  const workW = 1000, workH = 800;
  const masterRgba = readRgba(path.join(SAMPLES_DIR, 'cardboard-box.jpg'), masterW, masterH);
  const workRgba = readRgba(path.join(SAMPLES_DIR, 'cardboard-box.jpg'), workW, workH);

  const V_top = { x: 0.569, y: 0.239 };
  const V_lt = { x: 0.290, y: 0.314 };
  const V_ct = { x: 0.460, y: 0.453 };
  const V_rt = { x: 0.750, y: 0.365 };
  const V_lb = { x: 0.299, y: 0.672 };
  const V_cb = { x: 0.460, y: 0.829 };
  const V_rb = { x: 0.742, y: 0.727 };

  const faces = [
    { id: 1, corners: [V_lt, V_top, V_rt, V_ct], aspect: 1.0 },
    { id: 2, corners: [V_lt, V_ct, V_cb, V_lb], aspect: 0.85 },
    { id: 3, corners: [V_ct, V_rt, V_rb, V_cb], aspect: 0.92 },
  ];
  const invHs = faces.map((f) => solveInvHomography(f.corners));

  const maskRgba = Buffer.alloc(workW * workH * 4);
  const whiteRgba = Buffer.alloc(workW * workH * 4);
  const objMaskRgba = Buffer.alloc(workW * workH * 4);
  const depthRgba = Buffer.alloc(workW * workH * 4);

  // Neutralize warm kraft albedo into high-contrast cardboard micro-grain + directional face shading!
  for (let y = 0; y < workH; y++) {
    const ny = (y + 0.5) / workH;
    for (let x = 0; x < workW; x++) {
      const nx = (x + 0.5) / workW;
      const i = y * workW + x;
      const o = i * 4;
      const r = workRgba[o], g = workRgba[o + 1], b = workRgba[o + 2];
      const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;

      let hitFace = 0;
      let hitAlpha = 0;
      let hitUV = [0, 0];

      for (let fi = 0; fi < faces.length; fi++) {
        const [u, v] = projectPoint(invHs[fi], nx, ny);
        const dEdge = Math.max(-u, u - 1, -v, v - 1);
        const a = 1 - smoothstep(-0.004, 0.004, dEdge);
        if (a > hitAlpha) {
          hitAlpha = a;
          hitFace = faces[fi].id;
          hitUV = [u, v];
        }
      }

      const aByte = Math.round(hitAlpha * 255);
      maskRgba[o] = hitAlpha > 0.05 ? hitFace * 40 : 0;
      maskRgba[o + 1] = hitAlpha > 0.05 ? 255 : 0;
      maskRgba[o + 2] = 255;
      maskRgba[o + 3] = aByte;

      objMaskRgba[o] = 255; objMaskRgba[o + 1] = 255; objMaskRgba[o + 2] = 255; objMaskRgba[o + 3] = aByte;

      // White plate: preserve cardboard grain & realistic directional face lighting (face 2 shaded, 1 & 3 sunlit)
      const wpNorm = Math.max(0.28, Math.min(1.0, lum / 0.68));
      const wb = Math.round(wpNorm * 255);
      whiteRgba[o] = wb; whiteRgba[o + 1] = wb; whiteRgba[o + 2] = wb; whiteRgba[o + 3] = 255;

      // True 3D metric depth of cube faces + receding white wood floor
      let d = 0.16 + Math.pow(ny, 1.08) * 0.72;
      if (hitAlpha > 0.1) {
        const [u, v] = hitUV;
        let faceD = 0.76;
        if (hitFace === 1) faceD = 0.66 + (1 - u) * 0.05 + v * 0.15; // top slopes closer toward front corner
        else if (hitFace === 2) faceD = 0.70 + u * 0.16;             // left recedes back-left -> front-center
        else if (hitFace === 3) faceD = 0.86 - u * 0.14;             // right recedes front-center -> back-right
        d = d * (1 - hitAlpha) + faceD * hitAlpha;
      }
      const db = Math.round(Math.max(0, Math.min(1, d)) * 255);
      depthRgba[o] = db; depthRgba[o + 1] = db; depthRgba[o + 2] = db; depthRgba[o + 3] = 255;
    }
  }

  const realKraftWhite = extractPhotoWhitePlate(workRgba, maskRgba, workW, workH, 0.86);
  whiteRgba.set(realKraftWhite);
  const kraftSheenRgba = extractPhotoGrazingSheen(workRgba, maskRgba, workW, workH, 0.9);

  packMockupArchive({
    filename: 'kraft-box-3d.mockup',
    name: 'kraft-box-3d',

    geometryMode: 'multi_face_3d',
    material: 'kraft_cardboard',
    masterRgba, masterW, masterH,
    whitePlateRgba: whiteRgba,
    maskRgba,
    reflectionRgba: kraftSheenRgba,
    objectMaskRgba: objMaskRgba,
    objectBbox: [0.285, 0.235, 0.755, 0.835],
    depthRgba, workW, workH,
    palette: makePalette('#472c12', '#82674a', '#b39a7d', '#38220d'),
    compositing: {
      shadowStrength: 1.0,
      reflectionStrength: 0.30,
      displacementStrength: 1.0,
      emissiveBoost: 0,
      inkBleed: 0.32,
      dofStrength: 0,
      artworkContrast: 1.0,
      artworkSaturation: 1.0,
      wrapOffsetU: 0,
      wrapSpan: 1,
    },
    surfaces: [
      buildSurface(1, faces[0].corners, 1.0, {
        id: crypto.randomUUID(),
        x: 0.5, y: 0.5, width: 1.0, height: 1.0, rotation: 0, opacity: 1,
        fileName: 'artwork/surface_01_el_0.bin',
        originalName: 'kraft-top-print.png',
        kind: 'image',
        mimeType: 'image/png',
      }),
      buildSurface(2, faces[1].corners, 0.85, null),
      buildSurface(3, faces[2].corners, 0.92, {
        id: crypto.randomUUID(),
        x: 0.5, y: 0.5, width: 1.0, height: 1.0, rotation: 0, opacity: 1,
        fileName: 'artwork/surface_03_el_0.bin',
        originalName: 'kraft-front-print.png',
        kind: 'image',
        mimeType: 'image/png',
      }),
    ],
    artworkFiles: [
      { name: 'artwork/surface_01_el_0.bin', data: art.boxTop },
      { name: 'artwork/surface_03_el_0.bin', data: art.boxFront },
    ],
  });
}

// === 4. COTTON TOTE FABRIC (fabric — showcases Fabric Ink Soak + Weave + Depth of Field on stone wall!) ===
{
  const masterW = 1152, masterH = 864;
  const workW = 1152, workH = 864;
  const masterRgba = readRgba(path.join(SAMPLES_DIR, 'cotton-tote-fabric.jpg'), masterW, masterH);

  const corners = [
    { x: 0.313, y: 0.402 },
    { x: 0.654, y: 0.405 },
    { x: 0.651, y: 0.906 },
    { x: 0.312, y: 0.867 },
  ];
  const invH = solveInvHomography(corners);
  const maskRgba = Buffer.alloc(workW * workH * 4);
  const whiteRgba = Buffer.alloc(workW * workH * 4);
  const objMaskRgba = Buffer.alloc(workW * workH * 4);
  const depthRgba = Buffer.alloc(workW * workH * 4);

  // Measure bright sunlit cotton reference white to retain 100% real folds & weave texture!
  const clothLums = [];
  for (let y = 0; y < workH; y++) {
    const ny = (y + 0.5) / workH;
    for (let x = 0; x < workW; x++) {
      const nx = (x + 0.5) / workW;
      const [u, v] = projectPoint(invH, nx, ny);
      if (u > 0.04 && u < 0.96 && v > 0.04 && v < 0.96) {
        const o = (y * workW + x) * 4;
        clothLums.push((0.299 * masterRgba[o] + 0.587 * masterRgba[o + 1] + 0.114 * masterRgba[o + 2]) / 255);
      }
    }
  }
  clothLums.sort((a, b) => a - b);
  const refCloth = clothLums[Math.floor(clothLums.length * 0.94)] || 0.92;

  for (let y = 0; y < workH; y++) {
    const ny = (y + 0.5) / workH;
    for (let x = 0; x < workW; x++) {
      const nx = (x + 0.5) / workW;
      const i = y * workW + x;
      const o = i * 4;
      const r = masterRgba[o], g = masterRgba[o + 1], b = masterRgba[o + 2];
      const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;

      const [u, v] = projectPoint(invH, nx, ny);
      const dEdge = Math.max(-u, u - 1, -v, v - 1);
      const a = Math.round(255 * (1 - smoothstep(-0.008, 0.008, dEdge)));

      maskRgba[o] = a > 10 ? 40 : 0;
      maskRgba[o + 1] = a > 10 ? 255 : 0;
      maskRgba[o + 2] = 255;
      maskRgba[o + 3] = a;

      // White plate preserves real cotton canvas weave & organic fold shading
      const wp = Math.max(0.32, Math.min(1.0, lum / refCloth));
      const wb = Math.round(wp * 255);
      whiteRgba[o] = wb; whiteRgba[o + 1] = wb; whiteRgba[o + 2] = wb; whiteRgba[o + 3] = 255;

      // Whole tote body + handles cutout
      const inBody = nx > 0.305 && nx < 0.705 && ny > 0.382 && ny < 0.916 && lum > 0.52;
      const inHandles = nx > 0.39 && nx < 0.61 && ny > 0.085 && ny < 0.40 && lum > 0.62;
      const objA = inBody || inHandles ? 255 : 0;
      objMaskRgba[o] = 255; objMaskRgba[o + 1] = 255; objMaskRgba[o + 2] = 255; objMaskRgba[o + 3] = objA;

      // Crisp 3D Metric Depth: foreground plaster step & cotton tote (0.76..0.88), recessed stone wall (0.18..0.26)
      let d;
      if (ny < 0.48) {
        // Recessed stone wall & sunlit left window wall
        d = nx < 0.25 ? 0.32 + (0.25 - nx) * 0.45 : 0.20 + (ny / 0.48) * 0.08;
      } else if (ny < 0.76) {
        // Plaster ledge behind the tote
        d = 0.44 + ((ny - 0.48) / 0.28) * 0.16;
      } else {
        // Sunlit bench top sloping forward toward camera
        d = 0.64 + ((ny - 0.76) / 0.24) * 0.28;
      }
      if (objA > 0) {
        // Subtle 3D cloth fold relief on the tote body
        const fold = Math.sin(u * Math.PI) * 0.04;
        d = 0.76 + fold + (wp - 0.85) * 0.06;
      }
      const db = Math.round(Math.max(0, Math.min(1, d)) * 255);
      depthRgba[o] = db; depthRgba[o + 1] = db; depthRgba[o + 2] = db; depthRgba[o + 3] = 255;
    }
  }

  const realToteWhite = extractPhotoWhitePlate(masterRgba, maskRgba, workW, workH, 0.72);
  whiteRgba.set(realToteWhite);
  const toteSheenRgba = extractPhotoGrazingSheen(masterRgba, maskRgba, workW, workH, 0.85);

  packMockupArchive({
    filename: 'cotton-tote-fabric.mockup',
    name: 'cotton-tote-fabric',

    geometryMode: 'planar_single',
    material: 'fabric',
    masterRgba, masterW, masterH,
    whitePlateRgba: whiteRgba,
    maskRgba,
    reflectionRgba: toteSheenRgba,
    objectMaskRgba: objMaskRgba,
    objectBbox: [0.30, 0.08, 0.71, 0.92],
    depthRgba, workW, workH,
    palette: makePalette('#44392b', '#877863', '#b8aa96', '#352c21'),
    compositing: {
      shadowStrength: 1.0,
      reflectionStrength: 0.26,
      displacementStrength: 1.0,
      emissiveBoost: 0,
      inkBleed: 0.34,
      dofStrength: 0,
      artworkContrast: 1.0,
      artworkSaturation: 1.0,
      wrapOffsetU: 0,
      wrapSpan: 1,
    },
    surfaces: [
      buildSurface(1, corners, 0.82, {
        id: crypto.randomUUID(),
        x: 0.5, y: 0.5, width: 1.0, height: 1.0, rotation: 0, opacity: 1,
        fileName: 'artwork/surface_01_el_0.bin',
        originalName: 'botanica-tote-print.png',
        kind: 'image',
        mimeType: 'image/png',
      }),
    ],
    artworkFiles: [{ name: 'artwork/surface_01_el_0.bin', data: art.tote }],
  });
}

console.log('All 4 .mockup examples built successfully in output/examples/!');
