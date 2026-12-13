import { transformCanvasElement, artworkAt, type ElementHandle, type CanvasPoint, type SnapGuides } from '../canvasInteraction';
import { ProjectedSelection, projectSelection, type ProjectedSelectionGeometry } from '../../components/studio/ProjectedSelection';
import { designTokens } from '../../design/tokens';
import React, { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { motion } from 'motion/react';
import { useAppStore } from '../../store/useAppStore';
import { useFileDragState } from '../../hooks/useFileDragState';
import { isImageFile, isVideoFile } from '../imageUtils';
import { SNAP_MAGNET } from '../../components/motionConfig';
import type { MockupSurface } from '../../types/mockup';

interface Proxy3DCanvasProps {
  onUnavailable: () => void;
  surfaces: MockupSurface[];
  activeSurfaceId: number;
  mediaByElementId: Map<string, TexImageSource>;
  mediaVersion: number;
  accentColor?: string;
  mutedColor?: string;
  shadowColor?: string;
  edgeColor?: string;
  onSelectSurface: (id: number) => void;
  onOpenFile: (id: number) => void;
  onDropMediaOnSurface: (surfaceId: number, file: File) => void;
}

const FACE_CANVAS_SIZE = 768;

// Architectural top-right-front key light so the 3 visible faces at rest separate cleanly:
// Top (+Y): ~0.82 (crisp highlight) | Right-front (+X): ~0.55 (mid-lit) | Left-front (+Z): ~-0.20 (bold graphic shadow)
const GRAPHIC_KEY_DIR = new THREE.Vector3(0.55, 0.81, -0.20).normalize();

const GRAPHIC_FACE_VERT = /* glsl */ `
  varying vec2 vUv;
  varying vec3 vWorldNormal;
  varying vec3 vWorldPos;

  void main() {
    vUv = uv;
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldPos = wp.xyz;
    vWorldNormal = normalize(mat3(modelMatrix) * normal);
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const GRAPHIC_FACE_FRAG = /* glsl */ `
  precision highp float;

  uniform sampler2D uMap;
  uniform vec3 uKeyDir;
  uniform vec3 uShadowTint;
  uniform vec3 uHighlightTint;
  uniform vec3 uAccentColor;
  uniform vec3 uEdgeInk;
  uniform float uHasArt;
  uniform float uIsActive;
  uniform float uIsHover;
  uniform float uIsDragTarget;

  varying vec2 vUv;
  varying vec3 vWorldNormal;
  varying vec3 vWorldPos;

  void main() {
    vec4 tex = texture2D(uMap, vUv);
    vec3 albedo = tex.rgb;

    vec3 N = normalize(vWorldNormal);
    float ndotl = dot(N, normalize(uKeyDir));

    // 1. Stepped architectural graphic shading ramp (distinct Swiss graphic tonal planes)
    float b1 = smoothstep(-0.54, -0.28, ndotl); // deep under/back -> graphic shadow plane
    float b2 = smoothstep(-0.08,  0.16, ndotl); // graphic shadow -> cool mid plane
    float b3 = smoothstep( 0.34,  0.56, ndotl); // mid plane -> sunlit front plane
    float b4 = smoothstep( 0.68,  0.84, ndotl); // sunlit plane -> bright top crest plane
    float bandShade = 0.32 + 0.15 * b1 + 0.18 * b2 + 0.15 * b3 + 0.20 * b4;

    // 2. Subtle sculptural sweep across each plane (brighter toward top crest, grounded at base)
    float elev = clamp((vWorldPos.y + 0.92) / 1.84, 0.0, 1.0);
    float topPlane = smoothstep(0.65, 0.95, abs(N.y));
    // Vertical faces sweep gently bottom->top; top face sweeps gently back->front
    float acrossSweep = mix(
      mix(-0.075, 0.045, elev),
      mix(0.03, -0.02, clamp((vWorldPos.z + 0.9) / 1.8, 0.0, 1.0)),
      topPlane
    );
    float shade = clamp(bandShade + acrossSweep, 0.26, 1.03);

    // 3. Editorial duotone shadow tinting harmonized with the scene's OKLCH mini-palette
    // Shadow planes pick up rich tonal depth instead of muddy grey
    vec3 shadowTone = mix(vec3(0.42), uShadowTint, 0.45);
    vec3 litTone = mix(vec3(1.0), uHighlightTint, 0.08);
    vec3 shadeColor = mix(shadowTone, litTone, smoothstep(0.30, 0.98, shade));

    // Preserve vivid placed artwork legibility while keeping bold unmistakable graphic planes
    vec3 effectiveShade = mix(shadeColor, mix(vec3(1.0), shadeColor, 0.84), uHasArt);
    vec3 col = albedo * effectiveShade;

    // 4. Crisp 45-degree Swiss graphic micro-halftone screen inside shaded planes (fwidth AA = zero moire)
    float shadowAmt = 1.0 - smoothstep(0.50, 0.74, bandShade);
    vec2 rotUv = vec2(vUv.x + vUv.y, vUv.y - vUv.x) * 44.0;
    vec2 cell = fract(rotUv) - 0.5;
    float dDot = length(cell);
    float dotFw = max(fwidth(dDot), 0.025);
    float dotRadius = mix(0.16, 0.28, shadowAmt);
    float dotMask = 1.0 - smoothstep(dotRadius - dotFw, dotRadius + dotFw, dDot);
    float screenStrength = shadowAmt * mix(0.105, 0.036, uHasArt);
    col *= (1.0 - dotMask * screenStrength);

    // 5. Pixel-crisp architectural crease AO, ridge catchlight & seam hairlines
    vec2 fwUv = max(fwidth(vUv), vec2(0.0008));
    vec2 edgePx = min(vUv, 1.0 - vUv) / fwUv;
    float minEdgePx = min(edgePx.x, edgePx.y);

    // Subtle tonal crease grounding inside folds
    float creaseBand = 1.0 - smoothstep(1.2, 10.0, minEdgePx);
    col *= (1.0 - creaseBand * mix(0.065, 0.025, topPlane));

    // Crisp 1.4px specular catchlight right along bright ridges; graphic ink hairline along shaded folds
    float ridgeMask = 1.0 - smoothstep(0.75, 2.0, minEdgePx);
    float isBrightRidge = smoothstep(0.55, 0.82, bandShade);
    col = mix(col, mix(uEdgeInk, uHighlightTint, isBrightRidge), ridgeMask * mix(0.42, 0.48, isBrightRidge));

    // 6. Subtle interactive hover / active graphic feedback + corner registration brackets
    col = mix(col, min(vec3(1.0), col * 1.07 + vec3(0.025)), uIsHover * 0.75);

    // Crisp L-shaped Swiss corner ticks on the active/hovered face
    float cornerPresence = max(uIsActive * 0.9, uIsHover * 0.75);
    if (cornerPresence > 0.01) {
      vec2 cornerDist = min(vUv, 1.0 - vUv);
      float inCornerLen = step(max(cornerDist.x, cornerDist.y), 0.095);
      float onTickLine = 1.0 - smoothstep(1.3, 2.5, minEdgePx);
      float tick = inCornerLen * onTickLine;
      float activeBorder = (1.0 - smoothstep(1.1, 2.2, minEdgePx)) * 0.35;
      vec3 frameTint = mix(uEdgeInk, uAccentColor, 0.72);
      col = mix(col, frameTint, clamp(tick * 0.85 + activeBorder, 0.0, 0.9) * cornerPresence);
    }

    // Tactile drag-over target highlight
    if (uIsDragTarget > 0.01) {
      float dragBorder = 1.0 - smoothstep(4.0, 7.0, minEdgePx);
      col = mix(col, uAccentColor, 0.20 * uIsDragTarget);
      col = mix(col, uAccentColor, dragBorder * 0.85 * uIsDragTarget);
    }

    gl_FragColor = vec4(col, 1.0);
  }
`;

function estimateMatchedCameraPos(surfaces: MockupSurface[]): THREE.Vector3 {
  const sTop = surfaces[0];
  const sLeft = surfaces[1];
  const sRight = surfaces[2];

  if (!sTop || !sLeft || !sRight) {
    return new THREE.Vector3(3.85, 2.45, 2.15);
  }

  const spanX = (s: MockupSurface) => {
    const xs = s.corners.map((c) => c.x);
    return Math.max(...xs) - Math.min(...xs);
  };
  const spanY = (s: MockupSurface) => {
    const ys = s.corners.map((c) => c.y);
    return Math.max(...ys) - Math.min(...ys);
  };

  const leftW = Math.max(0.04, spanX(sLeft));
  const rightW = Math.max(0.04, spanX(sRight));
  const topH = Math.max(0.04, spanY(sTop));
  const frontH = Math.max(0.08, (spanY(sLeft) + spanY(sRight)) * 0.5);

  const yaw = Math.atan2(rightW, leftW);
  const pitch = Math.max(0.28, Math.min(0.88, Math.atan2(topH * 1.05, frontH)));

  const radius = 5.75;
  const horiz = radius * Math.cos(pitch);
  const cx = horiz * Math.sin(yaw);
  const cz = horiz * Math.cos(yaw);
  const cy = radius * Math.sin(pitch);

  return new THREE.Vector3(cx, cy, cz);
}

function estimateBoxDimensions(surfaces: MockupSurface[]): [number, number, number] {
  const sLeft = surfaces[1];
  const sRight = surfaces[2];
  if (!sLeft || !sRight) return [1.78, 1.78, 1.78];

  // Right face (+X) spans Z width and Y height; Left face (+Z) spans X width and Y height
  const ratioX = Math.max(0.68, Math.min(1.42, sLeft.aspectRatio || 1));
  const ratioZ = Math.max(0.68, Math.min(1.42, sRight.aspectRatio || 1));
  const maxDim = Math.max(ratioX, ratioZ, 1);
  const base = 1.82 / maxDim;
  return [ratioX * base, 1.0 * base, ratioZ * base];
}

function drawGraphicCheckerboard(
  ctx: CanvasRenderingContext2D,
  size: number,
  cell = 32
): void {
  // Ultra-clean refined editorial PNG checkerboard so the graphic 3D shading planes take center stage
  ctx.fillStyle = '#f8f8f7';
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = '#ecebe9';
  for (let y = 0; y < size; y += cell) {
    for (let x = 0; x < size; x += cell) {
      if (((x / cell + y / cell) & 1) === 1) {
        ctx.fillRect(x, y, cell, cell);
      }
    }
  }
}

function toShadowTintColor(hex: string | undefined): THREE.Color {
  const c = new THREE.Color(hex || '#383838');
  const hsl = { h: 0, s: 0, l: 0 };
  c.getHSL(hsl);
  // Keep scene hue subtly present in shadows while lifting lightness so shading reads graphic, never muddy black
  c.setHSL(hsl.h, Math.min(0.42, hsl.s * 0.72), Math.max(0.28, Math.min(0.44, hsl.l + 0.14)));
  return c;
}

function toEdgeInkColor(hex: string | undefined): THREE.Color {
  const c = new THREE.Color(hex || '#181818');
  const hsl = { h: 0, s: 0, l: 0 };
  c.getHSL(hsl);
  c.setHSL(hsl.h, Math.min(0.35, hsl.s * 0.6), Math.max(0.08, Math.min(0.16, hsl.l * 0.55)));
  return c;
}

export const Proxy3DCanvas: React.FC<Proxy3DCanvasProps> = ({
  onUnavailable,
  surfaces,
  activeSurfaceId,
  mediaByElementId,
  mediaVersion,
  accentColor = '#ffffff',
  mutedColor = 'rgba(255,255,255,0.42)',
  shadowColor = '#2e2b28',
  edgeColor = '#1c1a18',
  onSelectSurface,
  onOpenFile,
  onDropMediaOnSurface,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const [selection, setSelection] = useState<ProjectedSelectionGeometry | null>(null);
  const beginEditRef = useRef<((event: React.PointerEvent, handle: ElementHandle) => void) | null>(null);
  const [editMode, setEditMode] = useState(false);
  const invalidate = useRef<(() => void) | null>(null);
  const [dragDepthRef, dragOverFaceId, setDragOverFaceId] = useFileDragState<number | null>(null);

  const stateRef = useRef({
    surfaces,
    activeSurfaceId,
    mediaByElementId,
    mediaVersion,
    accentColor,
    shadowColor,
    edgeColor,
    onSelectSurface,
    onOpenFile,
    editMode,
    hoveredId: null as number | null,
    dragOverFaceId: null as number | null,
  });
  stateRef.current.surfaces = surfaces;
  stateRef.current.activeSurfaceId = activeSurfaceId;
  stateRef.current.mediaByElementId = mediaByElementId;
  stateRef.current.mediaVersion = mediaVersion;
  stateRef.current.accentColor = accentColor;
  stateRef.current.shadowColor = shadowColor;
  stateRef.current.edgeColor = edgeColor;
  stateRef.current.onSelectSurface = onSelectSurface;
  stateRef.current.onOpenFile = onOpenFile;
  stateRef.current.editMode = editMode;
  stateRef.current.dragOverFaceId = dragOverFaceId;

  useEffect(() => {
    invalidate.current?.();
  }, [surfaces, activeSurfaceId, mediaVersion, accentColor, shadowColor, edgeColor, editMode, dragOverFaceId]);

  const raycastFaceRef = useRef<((clientX: number, clientY: number) => number | null) | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(22, 1, 0.1, 100);
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        antialias: true,
        alpha: true,
        powerPreference: 'high-performance',
      });
    } catch {
      onUnavailable();
      return;
    }
    // Keep colors linear/crisp for exact editorial graphic tonal ramps (avoid ACES highlight washout!)
    renderer.toneMapping = THREE.NoToneMapping;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    // CSS tracks the panel between frames without clearing the last WebGL image.
    renderer.domElement.className = 'absolute inset-0 block w-full h-full';
    el.prepend(renderer.domElement);
    renderer.domElement.style.touchAction = 'none';
    renderer.domElement.setAttribute('aria-label', '3D artwork canvas');

    const faceSlotToSurfaceIdx: Record<number, number> = {
      2: 0, // Top (+Y) -> 01
      4: 1, // Left-Front (+Z) -> 02
      0: 2, // Right-Front (+X) -> 03
      1: 3, // Back-Left (-X)
      5: 2, // Back-Right (-Z)
      3: 0, // Bottom (-Y)
    };

    const faceCanvases: HTMLCanvasElement[] = [];
    const faceTextures: THREE.CanvasTexture[] = [];
    const materials: THREE.ShaderMaterial[] = [];
    const faceHasArt: boolean[] = [false, false, false, false, false, false];
    const smoothHover = [0, 0, 0, 0, 0, 0];
    const smoothActive = [0, 0, 0, 0, 0, 0];
    const smoothDrag = [0, 0, 0, 0, 0, 0];

    const initShadowTint = toShadowTintColor(stateRef.current.shadowColor);
    const initEdgeInk = toEdgeInkColor(stateRef.current.edgeColor);
    const initAccent = new THREE.Color(stateRef.current.accentColor || '#ffffff');
    const initHighlight = new THREE.Color('#ffffff').lerp(initAccent, 0.06);

    for (let i = 0; i < 6; i++) {
      const c = document.createElement('canvas');
      c.width = FACE_CANVAS_SIZE;
      c.height = FACE_CANVAS_SIZE;
      faceCanvases.push(c);
      const tex = new THREE.CanvasTexture(c);
      // Sample raw sRGB bytes directly inside our custom graphic shader so output colors match 2D artboard 1:1
      tex.colorSpace = THREE.NoColorSpace;
      tex.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
      faceTextures.push(tex);
      materials.push(
        new THREE.ShaderMaterial({
          vertexShader: GRAPHIC_FACE_VERT,
          fragmentShader: GRAPHIC_FACE_FRAG,
          uniforms: {
            uMap: { value: tex },
            uKeyDir: { value: GRAPHIC_KEY_DIR.clone() },
            uShadowTint: { value: initShadowTint.clone() },
            uHighlightTint: { value: initHighlight.clone() },
            uAccentColor: { value: initAccent.clone() },
            uEdgeInk: { value: initEdgeInk.clone() },
            uHasArt: { value: 0 },
            uIsActive: { value: 0 },
            uIsHover: { value: 0 },
            uIsDragTarget: { value: 0 },
          },
        })
      );
    }

    const [bw, bh, bd] = estimateBoxDimensions(stateRef.current.surfaces);
    const boxGeom = new THREE.BoxGeometry(bw, bh, bd);
    const boxMesh = new THREE.Mesh(boxGeom, materials);
    scene.add(boxMesh);

    // Crisp vector-sharp architectural crease & silhouette lines attached to the cube
    const edgesGeom = new THREE.EdgesGeometry(boxGeom, 15);
    const edgesMat = new THREE.LineBasicMaterial({
      color: initEdgeInk,
      transparent: true,
      opacity: 0.52,
    });
    const edgeLines = new THREE.LineSegments(edgesGeom, edgesMat);
    edgeLines.scale.setScalar(1.0018);
    boxMesh.add(edgeLines);

    let targetRotX = 0;
    let targetRotY = 0;
    let curRotX = 0;
    let curRotY = 0;
    let isDragging = false;
    let dragDist = 0;
    let prevX = 0;
    let prevY = 0;
    let velocityX = 0, velocityY = 0;
    let editDrag: { gesture: symbol; surfaceId: number; elementId: string; slot: number; start: CanvasPoint; size: CanvasPoint; element: import('../../types/mockup').CanvasElement; handle: ElementHandle } | null = null;
    let selectedSlot = 0;
    let guides: SnapGuides = { vCenter: false, hCenter: false };
    let lastSelectionKey = '';
    const exitEditing = () => {
      stateRef.current.editMode = false;
      setEditMode(false); setSelection(null);
      useAppStore.getState().setSelectedElementId(null);
      editDrag = null; lastSelectionKey = ''; guides = { vCenter: false, hCenter: false };
    };
    const facePoint = (slot: number, u: number, v: number) => {
      if (slot === 0) return new THREE.Vector3(bw/2, (.5-v)*bh, (.5-u)*bd);
      if (slot === 1) return new THREE.Vector3(-bw/2, (.5-v)*bh, (u-.5)*bd);
      if (slot === 2) return new THREE.Vector3((v-.5)*bw, bh/2, (.5-u)*bd);
      if (slot === 3) return new THREE.Vector3((u-.5)*bw, -bh/2, (.5-v)*bd);
      if (slot === 4) return new THREE.Vector3((u-.5)*bw, (.5-v)*bh, bd/2);
      return new THREE.Vector3((.5-u)*bw, (.5-v)*bh, -bd/2);
    };
    const project = (slot: number, u: number, v: number): CanvasPoint => {
      const point = facePoint(slot,u,v).applyMatrix4(boxMesh.matrixWorld).project(camera);
      return { x: (point.x+1)*el.clientWidth/2, y: (1-point.y)*el.clientHeight/2 };
    };
    // An infinite face plane keeps move/scale/rotation working after the pointer crosses the box silhouette.
    const planeUv = (clientX: number, clientY: number, slot: number): CanvasPoint | null => {
      const rect = renderer.domElement.getBoundingClientRect();
      pointer.set((clientX-rect.left)/rect.width*2-1, -(clientY-rect.top)/rect.height*2+1);
      raycaster.setFromCamera(pointer,camera);
      const localRay = raycaster.ray.clone().applyMatrix4(boxMesh.matrixWorld.clone().invert());
      const origin=facePoint(slot,0,0), axisU=facePoint(slot,1,0).sub(origin), axisV=facePoint(slot,0,1).sub(origin);
      const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(axisU.clone().cross(axisV).normalize(),origin);
      const point = localRay.intersectPlane(plane,new THREE.Vector3());
      if (!point) return null;
      point.sub(origin);
      return { x:point.dot(axisU)/axisU.lengthSq(), y:point.dot(axisV)/axisV.lengthSq() };
    };
    const startEditingDrag = (event: PointerEvent | React.PointerEvent, handle: ElementHandle) => {
      const current = stateRef.current;
      const surface = current.surfaces.find(s=>s.id===current.activeSurfaceId);
      const element = surface?.elements.find(e=>e.id===useAppStore.getState().selectedElementId);
      if (!surface || !element) return;
      const uv=planeUv(event.clientX,event.clientY,selectedSlot);
      if (!uv) return;
      event.preventDefault(); event.stopPropagation();
      const a=project(selectedSlot,0,.5),b=project(selectedSlot,1,.5);
      const width=Math.max(60,Math.hypot(a.x-b.x,a.y-b.y));
      const size={x:width,y:width/Math.max(.25,surface.aspectRatio||1)};
      editDrag={gesture:Symbol(),surfaceId:surface.id,elementId:element.id,slot:selectedSlot,start:{x:uv.x*size.x,y:uv.y*size.y},size,element:{...element},handle};
      isDragging=true; dragDist=0; prevX=event.clientX; prevY=event.clientY;
      velocityX=velocityY=0; targetRotX=curRotX; targetRotY=curRotY;
      renderer.domElement.setPointerCapture(event.pointerId);
    };
    beginEditRef.current=startEditingDrag;
    const detailedHit = (clientX: number, clientY: number) => {
      const rect = renderer.domElement.getBoundingClientRect();
      pointer.set((clientX - rect.left) / rect.width * 2 - 1, -(clientY - rect.top) / rect.height * 2 + 1);
      raycaster.setFromCamera(pointer, camera);
      const hit = raycaster.intersectObject(boxMesh, false)[0];
      if (!hit?.face || !hit.uv) return null;
      const index = faceSlotToSurfaceIdx[hit.face.materialIndex];
      const surface = stateRef.current.surfaces[index];
      if (!surface) return null;
      let u = hit.uv.x, v = 1 - hit.uv.y;
      if (hit.face.materialIndex === 2) { const originalU = u; u = 1 - v; v = originalU; }
      return { surface, u, v, slot: hit.face.materialIndex };
    };

    const raycaster = new THREE.Raycaster();
    const pointer = new THREE.Vector2();

    const pickFaceSurfaceId = (clientX: number, clientY: number): number | null => {
      const rect = renderer.domElement.getBoundingClientRect();
      pointer.x = ((clientX - rect.left) / rect.width) * 2 - 1;
      pointer.y = -((clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(pointer, camera);
      const hits = raycaster.intersectObject(boxMesh, false);
      if (!hits.length || hits[0].face == null) return null;
      const matIdx = hits[0].face.materialIndex;
      const surfIdx = faceSlotToSurfaceIdx[matIdx] ?? 0;
      const surf = stateRef.current.surfaces[surfIdx] || stateRef.current.surfaces[0];
      return surf ? surf.id : null;
    };

    raycastFaceRef.current = pickFaceSurfaceId;

    const onPointerDown = (e: PointerEvent) => {
      e.stopPropagation();
      isDragging = true;
      editDrag = null;
      velocityX = velocityY = 0;
      const hit = detailedHit(e.clientX, e.clientY);
      if (stateRef.current.editMode) {
        if (hit?.surface.id === stateRef.current.activeSurfaceId) {
          const aspect = hit.surface.aspectRatio || 1;
          const target = artworkAt(hit.surface.elements, aspect, hit.u, hit.v);
          if (target) {
            selectedSlot=hit.slot;
            useAppStore.getState().setSelectedElementId(target.id);
            startEditingDrag(e,'move'); return;
          }
        }
        exitEditing();
      }
      dragDist = 0;
      prevX = e.clientX;
      prevY = e.clientY;
      renderer.domElement.setPointerCapture(e.pointerId);
    };

    const onPointerMove = (e: PointerEvent) => {
      if (isDragging) {
        schedule();
        const dx = e.clientX - prevX;
        const dy = e.clientY - prevY;
        dragDist += Math.hypot(dx, dy);
        prevX = e.clientX;
        prevY = e.clientY;
        if (editDrag) {
          const uv=planeUv(e.clientX,e.clientY,editDrag.slot);
          if (uv) {
            const result=transformCanvasElement(editDrag.element,editDrag.handle,editDrag.size,editDrag.start,{x:uv.x*editDrag.size.x,y:uv.y*editDrag.size.y},e);
            guides=result.guides;
            useAppStore.getState().updateCanvasElement(editDrag.surfaceId,editDrag.elementId,result.patch,editDrag.gesture);
          }
        } else {
          velocityY = dx * 0.004; velocityX = dy * 0.004;
          targetRotY = Math.max(-0.38, Math.min(0.38, targetRotY + dx * 0.006));
          targetRotX = Math.max(-0.22, Math.min(0.22, targetRotX + dy * 0.006));
        }
      } else {
        const hitId = pickFaceSurfaceId(e.clientX, e.clientY);
        if (hitId !== stateRef.current.hoveredId) {
          stateRef.current.hoveredId = hitId;
          schedule();
          renderer.domElement.style.cursor = hitId ? 'pointer' : 'grab';
        }
      }
    };

    const onPointerUp = (e: PointerEvent) => {
      schedule();
      if (isDragging && dragDist < 6) {
        const hitId = pickFaceSurfaceId(e.clientX, e.clientY);
        if (hitId != null) {
          stateRef.current.onSelectSurface(hitId);
          const surface=stateRef.current.surfaces.find(s=>s.id===hitId);
          if (!editDrag && !surface?.elements.length) stateRef.current.onOpenFile(hitId);
        }
      }
      isDragging = false;
      editDrag = null;
      guides={vCenter:false,hCenter:false};
      try {
        renderer.domElement.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
    };

    const onPointerLeave = () => {
      if (stateRef.current.hoveredId !== null) {
        stateRef.current.hoveredId = null;
        schedule();
      }
    };

    const onDblClick = (event: MouseEvent) => {
      event.preventDefault(); event.stopPropagation();
      const hit=detailedHit(event.clientX,event.clientY);
      if (!hit || !hit.surface.elements.length) { exitEditing(); return; }
      selectedSlot=hit.slot;
      stateRef.current.onSelectSurface(hit.surface.id);
      stateRef.current.activeSurfaceId=hit.surface.id;
      const aspect=hit.surface.aspectRatio||1;
      const element = artworkAt(hit.surface.elements, aspect, hit.u, hit.v) ?? hit.surface.elements.at(-1)!;
      useAppStore.getState().setSelectedElementId(element.id);
      stateRef.current.editMode=true; setEditMode(true);
      velocityX=velocityY=0; targetRotX=curRotX; targetRotY=curRotY;
    };
    const onOutside = (event: PointerEvent) => {
      if (stateRef.current.editMode && !containerRef.current?.contains(event.target as Node)) exitEditing();
    };
    const onKey = (event: KeyboardEvent) => {
      if (useAppStore.getState().exportOpen) return;
      if (event.key === 'Escape' && stateRef.current.editMode) { exitEditing(); return; }
      if (!stateRef.current.editMode || !['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(event.key)) return;
      const target = event.target as HTMLElement;
      if (target?.matches('input,textarea,select') || target?.isContentEditable) return;
      const store = useAppStore.getState();
      const surface = stateRef.current.surfaces.find(s=>s.id===stateRef.current.activeSurfaceId);
      const element = surface?.elements.find(e=>e.id===store.selectedElementId);
      if (!surface || !element) return;
      event.preventDefault();
      const a=project(selectedSlot,0,.5),b=project(selectedSlot,1,.5);
      const width=Math.max(60,Math.hypot(a.x-b.x,a.y-b.y)),height=width/(surface.aspectRatio||1),step=event.shiftKey?10:1;
      store.updateCanvasElement(surface.id,element.id,{
        x:element.x+(event.key==='ArrowLeft'?-step:event.key==='ArrowRight'?step:0)/width,
        y:element.y+(event.key==='ArrowUp'?-step:event.key==='ArrowDown'?step:0)/height,
      });
    };
    document.addEventListener('pointerdown',onOutside,true);
    window.addEventListener('keydown',onKey);


    renderer.domElement.addEventListener('pointerdown', onPointerDown);
    renderer.domElement.addEventListener('pointermove', onPointerMove);
    renderer.domElement.addEventListener('pointerup', onPointerUp);
    renderer.domElement.addEventListener('pointercancel', onPointerUp);
    renderer.domElement.addEventListener('pointerleave', onPointerLeave);
    renderer.domElement.addEventListener('dblclick', onDblClick);

    const lastFace = new Map<number, { elements: MockupSurface['elements'] | undefined; aspect?: number; label?: string; badge: boolean; version: number; video: string }>();
    const drawFaceCanvasIfDirty = (matIdx: number): boolean => {
      const surfIdx = faceSlotToSurfaceIdx[matIdx] ?? 0;
      const surf = stateRef.current.surfaces[surfIdx];
      const isHover = Boolean(surf && surf.id === stateRef.current.hoveredId);
      const isDragTarget = Boolean(surf && surf.id === stateRef.current.dragOverFaceId);
      const mVer = stateRef.current.mediaVersion;

      let video = '';
      for (const item of surf?.elements ?? []) {
        if (item.media.kind !== 'video') continue;
        const src = stateRef.current.mediaByElementId.get(item.id);
        if (src instanceof HTMLVideoElement) {
          video += `${src.readyState}:${src.getVideoPlaybackQuality?.().totalVideoFrames || src.currentTime};`;
        }
      }
      const old = lastFace.get(matIdx);
      const badge = isHover || isDragTarget;
      if (old && old.elements === surf?.elements && old.aspect === surf?.aspectRatio && old.label === surf?.label
        && old.badge === badge && old.version === mVer && old.video === video) return false;
      lastFace.set(matIdx, { elements: surf?.elements, aspect: surf?.aspectRatio, label: surf?.label, badge, version: mVer, video });

      const S = FACE_CANVAS_SIZE;
      const c = faceCanvases[matIdx];
      const ctx = c.getContext('2d')!;

      // Clean refined editorial checkerboard base
      drawGraphicCheckerboard(ctx, S, 32);

      let drewAny = false;
      if (surf && surf.elements.length > 0) {
        ctx.save();
        // Align Top (+Y) UV orientation with the mockup photo (-90deg CCW maps TL->left, TR->back, BR->right, BL->front)
        if (matIdx === 2) {
          ctx.translate(S / 2, S / 2);
          ctx.rotate(-Math.PI / 2);
          ctx.translate(-S / 2, -S / 2);
        }
        for (const item of surf.elements) {
          const src = stateRef.current.mediaByElementId.get(item.id);
          if (!src) continue;
          if (src instanceof HTMLVideoElement && (src.readyState < 2 || src.videoWidth === 0)) {
            continue;
          }
          try {
            ctx.save();
            ctx.globalAlpha = item.opacity ?? 1;
            ctx.translate(item.x * S, item.y * S);
            const aspect = surf.aspectRatio || 1;
            ctx.scale(1 / aspect, 1);
            ctx.rotate((item.rotation * Math.PI) / 180);
            ctx.drawImage(
              src as CanvasImageSource,
              (-item.width * S * aspect) / 2,
              (-item.height * S) / 2,
              item.width * S * aspect,
              item.height * S
            );
            ctx.restore();
            drewAny = true;
          } catch {
            // Video frame pending
          }
        }
        ctx.restore();
      }

      faceHasArt[matIdx] = drewAny;
      const label = surf ? surf.label : String(surfIdx + 1).padStart(2, '0');

      if (!drewAny) {
        // Iconic Swiss editorial typography on blank faces (aligned upright for the viewer)
        ctx.save();
        if (matIdx === 2) {
          ctx.translate(S / 2, S / 2);
          ctx.rotate(-Math.PI / 2);
          ctx.translate(-S / 2, -S / 2);
        }
        ctx.font = `400 ${Math.round(S * 0.24)}px ${designTokens.font.family}`;
        ctx.textBaseline = 'alphabetic';
        ctx.fillStyle = '#141414';
        ctx.fillText(label, Math.round(S * 0.068), Math.round(S * 0.91));
        ctx.restore();
      } else if (isHover || isDragTarget) {
        // When artwork is placed, NEVER collide giant text over user art — show a crisp Swiss corner badge on hover/drag only
        ctx.save();
        if (matIdx === 2) {
          ctx.translate(S / 2, S / 2);
          ctx.rotate(-Math.PI / 2);
          ctx.translate(-S / 2, -S / 2);
        }
        const pad = Math.round(S * 0.045);
        const bwPill = Math.round(S * 0.16);
        const bhPill = Math.round(S * 0.095);
        const rx = pad;
        const ry = S - pad - bhPill;
        ctx.fillStyle = 'rgba(18,18,18,0.82)';
        ctx.beginPath();
        ctx.roundRect(rx, ry, bwPill, bhPill, bhPill / 2);
        ctx.fill();
        ctx.font = `500 ${Math.round(S * 0.052)}px ${designTokens.font.family}`;
        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, rx + bwPill / 2, ry + bhPill / 2 + 1);
        ctx.restore();
      }

      faceTextures[matIdx].needsUpdate = true;
      return true;
    };

    let lastPaletteKey = '';
    let resizePending = true;
    let width = 0, height = 0, pixelRatio = 0;
    const fitCamera = () => {
      const aspect = width / height;
      camera.aspect = aspect;
      const radius = Math.sqrt(bw * bw + bh * bh + bd * bd) / 2;
      const fov = camera.fov * Math.PI / 180;
      const distance = radius / Math.sin(Math.atan(Math.tan(fov / 2) * Math.min(1, aspect))) * 1.10;
      const direction = estimateMatchedCameraPos(stateRef.current.surfaces).normalize().lerp(new THREE.Vector3(1, 0.74, 1).normalize(), 0.65).normalize();
      camera.position.copy(direction.multiplyScalar(distance)); camera.lookAt(0, 0, 0); camera.updateProjectionMatrix();
    };
    let rafId = 0;
    const schedule = () => {
      if (!rafId) rafId = requestAnimationFrame(animate);
    };
    const animate = () => {
      rafId = 0;
      let needsSceneRender = false;
      // ResizeObserver runs after rAF. Resizing the buffer there would erase
      // the frame we just drew. Commit the new buffer and its pixels together.
      if (resizePending) {
        const w = el.clientWidth, h = el.clientHeight;
        if (!w || !h) return;
        resizePending = false;
        const dpr = Math.min(window.devicePixelRatio, 2);
        if (w !== width || h !== height || dpr !== pixelRatio) {
          width = w;
          height = h;
          pixelRatio = dpr;
          renderer.setDrawingBufferSize(width, height, pixelRatio);
          fitCamera();
          needsSceneRender = true;
        }
      }

      // Sync palette uniforms if the scene's extracted OKLCH colors changed
      const pKey = `${stateRef.current.shadowColor}|${stateRef.current.edgeColor}|${stateRef.current.accentColor}`;
      if (pKey !== lastPaletteKey) {
        lastPaletteKey = pKey;
        const st = toShadowTintColor(stateRef.current.shadowColor);
        const ei = toEdgeInkColor(stateRef.current.edgeColor);
        const ac = new THREE.Color(stateRef.current.accentColor || '#ffffff');
        const hi = new THREE.Color('#ffffff').lerp(ac, 0.06);
        edgesMat.color.copy(ei);
        for (let i = 0; i < 6; i++) {
          materials[i].uniforms.uShadowTint.value.copy(st);
          materials[i].uniforms.uHighlightTint.value.copy(hi);
          materials[i].uniforms.uAccentColor.value.copy(ac);
          materials[i].uniforms.uEdgeInk.value.copy(ei);
        }
        needsSceneRender = true;
      }

      if (!isDragging && Math.abs(velocityX) + Math.abs(velocityY) > 0.0001) {
        targetRotX = Math.max(-0.22, Math.min(0.22, targetRotX + velocityX));
        targetRotY = Math.max(-0.38, Math.min(0.38, targetRotY + velocityY));
        velocityX *= 0.88; velocityY *= 0.88;
      }
      const dRotX = targetRotX - curRotX;
      const dRotY = targetRotY - curRotY;
      const rotating = Math.abs(dRotX) > 0.0005 || Math.abs(dRotY) > 0.0005;
      if (rotating) {
        curRotX += dRotX * 0.14;
        curRotY += dRotY * 0.14;
        boxMesh.rotation.x = curRotX;
        boxMesh.rotation.y = curRotY;
      }

      if (stateRef.current.editMode) {
        boxMesh.updateMatrixWorld(true); camera.updateMatrixWorld(true);
        const surface=stateRef.current.surfaces.find(s=>s.id===stateRef.current.activeSurfaceId);
        const element=surface?.elements.find(item=>item.id===useAppStore.getState().selectedElementId);
        if (surface && element) {
          const geometry = projectSelection(element, surface.aspectRatio || 1, (u, v) => project(selectedSlot, u, v), guides);
          const key = [...geometry.corners, ...geometry.mids, geometry.rotate, ...geometry.guides.flat()]
            .map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join('|');
          if (key !== lastSelectionKey) { lastSelectionKey = key; setSelection(geometry); }
        } else if (lastSelectionKey) { lastSelectionKey=''; setSelection(null); }
      } else if (lastSelectionKey) { lastSelectionKey=''; setSelection(null); }

      let faceUpdated = false;
      for (let i = 0; i < 6; i++) {
        if (drawFaceCanvasIfDirty(i)) faceUpdated = true;
        const surfIdx = faceSlotToSurfaceIdx[i] ?? 0;
        const surf = stateRef.current.surfaces[surfIdx];
        const tActive = surf && surf.id === stateRef.current.activeSurfaceId ? 1 : 0;
        const tHover = surf && surf.id === stateRef.current.hoveredId ? 1 : 0;
        const tDrag = surf && surf.id === stateRef.current.dragOverFaceId ? 1 : 0;
        const hasArtVal = faceHasArt[i] ? 1 : 0;

        if (Math.abs(tHover - smoothHover[i]) > 0.004) {
          smoothHover[i] += (tHover - smoothHover[i]) * 0.24;
          faceUpdated = true;
        } else if (smoothHover[i] !== tHover) {
          smoothHover[i] = tHover;
          faceUpdated = true;
        }

        if (Math.abs(tActive - smoothActive[i]) > 0.004) {
          smoothActive[i] += (tActive - smoothActive[i]) * 0.22;
          faceUpdated = true;
        } else if (smoothActive[i] !== tActive) {
          smoothActive[i] = tActive;
          faceUpdated = true;
        }

        if (Math.abs(tDrag - smoothDrag[i]) > 0.004) {
          smoothDrag[i] += (tDrag - smoothDrag[i]) * 0.28;
          faceUpdated = true;
        } else if (smoothDrag[i] !== tDrag) {
          smoothDrag[i] = tDrag;
          faceUpdated = true;
        }

        const u = materials[i].uniforms;
        if (u.uHasArt.value !== hasArtVal) {
          u.uHasArt.value = hasArtVal;
          faceUpdated = true;
        }
        u.uIsActive.value = smoothActive[i];
        u.uIsHover.value = smoothHover[i];
        u.uIsDragTarget.value = smoothDrag[i];
      }

      if (rotating || faceUpdated || needsSceneRender) {
        renderer.render(scene, camera);
      }
      // Stop the loop entirely once inertia and the hover transition settle.
      const hasVideo = stateRef.current.surfaces.some(s => s.elements.some(e => e.media.kind === 'video'));
      if (rotating || faceUpdated || hasVideo || (!isDragging && Math.abs(velocityX) + Math.abs(velocityY) > 0.0001)) schedule();
    };
    const resizeObserver = new ResizeObserver(() => {
      resizePending = true;
      schedule();
    });
    resizeObserver.observe(el);
    invalidate.current = schedule;
    const unsubscribe = useAppStore.subscribe((state, previous) => {
      if (state.selectedElementId !== previous.selectedElementId) schedule();
    });
    schedule();

    return () => {
      unsubscribe();
      invalidate.current = null;
      cancelAnimationFrame(rafId);
      resizeObserver.disconnect();
      renderer.domElement.removeEventListener('pointerdown', onPointerDown);
      renderer.domElement.removeEventListener('pointermove', onPointerMove);
      renderer.domElement.removeEventListener('pointerup', onPointerUp);
      renderer.domElement.removeEventListener('pointercancel', onPointerUp);
      document.removeEventListener('pointerdown',onOutside,true);
      window.removeEventListener('keydown',onKey);
      beginEditRef.current=null;
      renderer.domElement.removeEventListener('pointerleave', onPointerLeave);
      renderer.domElement.removeEventListener('dblclick', onDblClick);
      boxGeom.dispose();
      edgesGeom.dispose();
      edgesMat.dispose();
      materials.forEach((m) => m.dispose());
      faceTextures.forEach((t) => t.dispose());
      renderer.dispose();
      renderer.domElement.remove();
    };
  }, []);

  const [justDropped, setJustDropped] = useState(false);

  const handleDragEnter = (e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    const hitId = raycastFaceRef.current?.(e.clientX, e.clientY) ?? activeSurfaceId;
    setDragOverFaceId(hitId);
  };

  const handleDragOver = (e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    const hitId = raycastFaceRef.current?.(e.clientX, e.clientY) ?? activeSurfaceId;
    setDragOverFaceId(hitId);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setDragOverFaceId(null);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const hitId = raycastFaceRef.current?.(e.clientX, e.clientY) ?? activeSurfaceId;
    dragDepthRef.current = 0;
    setDragOverFaceId(null);
    const file = e.dataTransfer.files?.[0];
    if (file && (isImageFile(file) || isVideoFile(file))) {
      onDropMediaOnSurface(hitId, file);
      setJustDropped(true);
      window.setTimeout(() => setJustDropped(false), 200);
    }
  };

  return (
    <div
      ref={rootRef}
      data-editing-3d={editMode}
      className="relative w-full h-full flex flex-col items-center justify-center select-none overflow-visible"
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <motion.div
        ref={containerRef}
        animate={{
          scale: dragOverFaceId !== null ? 1.055 : justDropped ? 0.968 : 1,
          y: dragOverFaceId !== null ? -4 : 0,
        }}
        transition={SNAP_MAGNET}
        className="relative w-full h-[78%] max-h-[600px] overflow-visible"
      >
        {editMode && selection && <ProjectedSelection geometry={selection} color={accentColor} ring={shadowColor} onStart={(event,handle)=>beginEditRef.current?.(event,handle)} />}
      </motion.div>



    </div>
  );
};
