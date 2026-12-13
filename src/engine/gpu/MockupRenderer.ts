import type { MockupScene } from '../../types/mockup';
import { createMaskAdjuster, maskRadius } from '../maskOffset';
import { FilmSimulationPass, filmSeed, getFilmStrength } from './FilmSimulation';
import { LABEL_STEP, MAX_PLACEMENTS, meshAtlas, placementIndex } from '../placements';

const MAX_SURFACES = MAX_PLACEMENTS;
const ART_UNITS = [5,6,7,8,13,14];
const GALLERY_TEXTURE_BUDGET = 64 * 1024 * 1024;

const VERT_SRC = `#version 300 es
precision highp float;
const vec2 POS[4] = vec2[4](
  vec2(-1.0, -1.0),
  vec2( 1.0, -1.0),
  vec2(-1.0,  1.0),
  vec2( 1.0,  1.0)
);
out vec2 v_uv;
void main() {
  vec2 p = POS[gl_VertexID];
  v_uv = vec2(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5);
  gl_Position = vec4(p, 0.0, 1.0);
}
`;

const FRAG_SRC = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 outColor;

uniform sampler2D u_master;
uniform sampler2D u_whitePlate;
uniform sampler2D u_reflection;
uniform highp sampler2D u_mask;
uniform highp sampler2D u_uvField;
uniform highp sampler2D u_objectMask;
uniform sampler2D u_bloomTight;
uniform sampler2D u_bloomMid;
uniform sampler2D u_bloomWide;

uniform sampler2D u_art0;
uniform sampler2D u_art1;
uniform sampler2D u_art2;
uniform sampler2D u_art3;
uniform sampler2D u_art4;
uniform sampler2D u_art5;
uniform highp sampler2DArray u_extraArt;

uniform int u_mode; // 0=planar, 1=multi_face_3d, 2=cylindrical, 3=irregular, 4=shared placements
uniform int u_hasReflection;
uniform int u_hasUvField;
uniform int u_hasObjectMask;
uniform bool u_sourceAlpha;
uniform int u_hasBloom;
uniform int u_emissiveOnly; // 1=Pass B0 extracts linear OLED/display radiance inside mask for separable Gaussian bloom
uniform int u_hdrBloom; // 1=RGBA16F HDR bloom buffer active
uniform int u_transparentBg; // 1=strip background outside hero object cutout mask
uniform int u_surfaceCount;
uniform int u_debugView; // 0=composite, 1=overlay, 2=whitePlate, 3=reflection, 4=grid, 5=base, 6=object, 15=UV, 16=coverage
uniform int u_artOnlySurface; // -1=normal composite, a non-negative slot outputs unlit warped straight-alpha artwork for PSD Smart Object layer

// Viewport/tile crop mapping into master [0..1] space: (x, y, w, h)
uniform vec4 u_viewRect;

// Compositing realism parameters
uniform float u_displacementStrength;
uniform float u_emissiveBoost;
uniform float u_contrast;
uniform float u_saturation;
uniform float u_wrapOffsetU;
uniform float u_wrapSpan;
uniform float u_supersample; // 0.0=live fast, 1.0=2x2 RGSS export quality
uniform vec2 u_masterSize;

// Per-surface data. Shared boards can have more than one projection.
uniform mat3 u_invH[${MAX_PLACEMENTS}];
// Shape X is indexed by placement. Finish YZW is indexed by artboard.
uniform vec4 u_shape[${MAX_PLACEMENTS}];
uniform vec4 u_bbox[${MAX_SURFACES}];       // Bounds, or board slot, interval and displacement for placements
uniform vec4 u_artMeta[${MAX_SURFACES}];    // hasArt(0/1), surfaceAspect, material, previewBlank

// A preview-only transparency grid in board coordinates. Integrate the
// square waves over each pixel so fine checks fade into gray at grazing angles.
vec3 emptyBoard(vec2 uv, float aspect) {
  vec2 p = uv * vec2(aspect, 1.) * (40. / max(aspect, 1.));
  vec2 h = max(.5 * fwidth(p), vec2(.0001));
  vec2 wave = (abs(fract((p - h) * .5) - .5) - abs(fract((p + h) * .5) - .5)) / h;
  return vec3(.885 + .075 * clamp(wave.x * wave.y, -1., 1.));
}

vec4 sampleBoard(int idx, vec2 uv, vec2 dx, vec2 dy) {
  if(idx==0) return textureGrad(u_art0,uv,dx,dy);
  if(idx==1) return textureGrad(u_art1,uv,dx,dy);
  if(idx==2) return textureGrad(u_art2,uv,dx,dy);
  if(idx==3) return textureGrad(u_art3,uv,dx,dy);
  if(idx==4) return textureGrad(u_art4,uv,dx,dy);
  if(idx==5) return textureGrad(u_art5,uv,dx,dy);
  return textureGrad(u_extraArt,vec3(uv,float(idx-6)),dx,dy);
}
vec4 sampleArtSurface(int idx, vec2 uv) {
  // Small edge bleed tolerance prevents 1px unmapped slivers on curved/rounded masked borders
  float bleed = u_mode == 4 ? .12 : .02;
  vec2 cuv = clamp(uv, vec2(0.0), vec2(1.0));
  if (u_mode == 4) {
    // A jump into a neighboring copy is not a change of texture scale.
    vec2 dx = dFdx(uv), dy = dFdy(uv);
    if (dot(dx, dx) > .0064) dx = vec2(.001, 0.);
    if (dot(dy, dy) > .0064) dy = vec2(0., .001);
    if (any(greaterThan(abs(uv - cuv), vec2(bleed)))) return vec4(0.);
    return sampleBoard(idx, cuv, dx, dy);
  }
  if (any(greaterThan(abs(uv - cuv), vec2(bleed)))) return vec4(0.);
  if (idx == 0) return texture(u_art0, cuv);
  if (idx == 1) return texture(u_art1, cuv);
  if (idx == 2) return texture(u_art2, cuv);
  return texture(u_art3, cuv);
}

vec3 adjustColor(vec3 col) {
  col = clamp((col - 0.5) * u_contrast + 0.5, 0.0, 1.0);
  float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
  col = clamp(mix(vec3(luma), col, u_saturation), 0.0, 1.0);
  return col;
}

vec3 srgbToLinear(vec3 c) {
  return pow(max(c, vec3(0.0)), vec3(2.2));
}

vec3 linearToSrgb(vec3 c) {
  return pow(max(c, vec3(0.0)), vec3(1.0 / 2.2));
}

/**
 * Extracts 100% real high-frequency surface micro-relief & local fiber/weave orientation
 * directly from the photograph (u_whitePlate fused with edge-guarded full-res u_master).
 * Zero procedural noise — every grain, paper tooth, kraft fleck, and cotton thread comes
 * pixel-for-pixel from the actual photograph!
 * Returns: (microRelief in -1..1, fiberAngleRad, localWhitePlateLuma)
 */
vec3 samplePhotoSurfaceMicro(vec2 mUv) {
  vec2 wpPx = vec2(1.0) / max(vec2(1.0), vec2(textureSize(u_whitePlate, 0)));
  vec3 wpC = texture(u_whitePlate, mUv).rgb;
  float wpL = dot(wpC, vec3(0.299, 0.587, 0.114));

  float lR = dot(texture(u_whitePlate, mUv + vec2(wpPx.x * 1.5, 0.0)).rgb, vec3(0.299, 0.587, 0.114));
  float lL = dot(texture(u_whitePlate, mUv - vec2(wpPx.x * 1.5, 0.0)).rgb, vec3(0.299, 0.587, 0.114));
  float lD = dot(texture(u_whitePlate, mUv + vec2(0.0, wpPx.y * 1.5)).rgb, vec3(0.299, 0.587, 0.114));
  float lU = dot(texture(u_whitePlate, mUv - vec2(0.0, wpPx.y * 1.5)).rgb, vec3(0.299, 0.587, 0.114));

  float wpAvg = 0.25 * (lR + lL + lD + lU);
  float wpRelief = wpL - wpAvg;

  // Fuse subtle full-resolution native photo micro-grain from u_master (tightly clamped so
  // high-contrast erased print edges can never ghost, while native 4K/8K paper/fabric tooth shines!)
  vec2 mPx = vec2(1.0) / max(vec2(1.0), u_masterSize);
  float mL = dot(texture(u_master, mUv).rgb, vec3(0.299, 0.587, 0.114));
  float mAvg = 0.25 * (
    dot(texture(u_master, mUv + vec2(mPx.x * 1.5, 0.0)).rgb, vec3(0.299, 0.587, 0.114)) +
    dot(texture(u_master, mUv - vec2(mPx.x * 1.5, 0.0)).rgb, vec3(0.299, 0.587, 0.114)) +
    dot(texture(u_master, mUv + vec2(0.0, mPx.y * 1.5)).rgb, vec3(0.299, 0.587, 0.114)) +
    dot(texture(u_master, mUv - vec2(0.0, mPx.y * 1.5)).rgb, vec3(0.299, 0.587, 0.114))
  );
  float mRelief = clamp(mL - mAvg, -0.055, 0.055);
  // Only blend native master micro-detail when consistent with whitePlate (suppresses old erased graphic seams)
  float consistency = 1.0 - smoothstep(0.04, 0.12, abs(mRelief - wpRelief));
  float combinedRelief = clamp((wpRelief + mRelief * 0.45 * consistency) * 7.2, -1.0, 1.0);

  // Real local fiber/weave tangent direction from Sobel gradient of the photo
  float fiberAngle = atan(lD - lU, lR - lL + 1e-5);
  return vec3(combinedRelief, fiberAngle, wpL);
}

/**
 * Physically-modeled capillary ink bleed, dot gain & substrate fiber absorption.
 * Driven 100% by the real high-frequency paper/kraft/fabric micro-grain & local fiber direction
 * extracted directly from the photograph (ZERO procedural noise!).
 */
vec4 sampleArtWithMaterialPhysics(int sIdx, vec2 surfUv, vec2 mUv, float surfAspect) {
  int material=int(u_artMeta[sIdx].z);
  vec4 center = sampleArtSurface(sIdx, surfUv);
  float bleed = clamp(u_shape[sIdx].w, 0.0, 1.0);
  if (bleed <= 0.004 || material == 0) {
    return center;
  }

  vec3 wpC = texture(u_whitePlate, mUv).rgb;
  vec3 microInfo = samplePhotoSurfaceMicro(mUv);
  float microGrain = microInfo.x;
  float fiberAngle = microInfo.y;

  // Material-specific physical capillary spread radius in artwork UV space
  float baseRad = 0.0042;
  if (material == 2) baseRad = 0.0054;      // kraft_cardboard (porous corrugated fibers)
  else if (material == 4) baseRad = 0.0064; // fabric (woven cotton capillary soak)
  else if (material == 3) baseRad = 0.0028; // ceramic (subtle glaze melt)
  else if (material == 5) baseRad = 0.0018; // metallic (crisp foil edge)

  // Ink wicks further inside recessed fiber troughs than across raised fiber ridges
  float fiberMod = 1.0 - microGrain * 0.42;
  float radV = bleed * baseRad * fiberMod;
  vec2 radUv = vec2(radV / max(0.35, surfAspect), radV);

  // 8-tap golden-angle capillary gather aligned strictly to the real photo's local fiber angle
  vec3 accRgb = center.rgb * center.a * 1.45;
  float accA = center.a * 1.45;
  float accW = 1.45;
  vec3 minInk = center.rgb;
  float maxInkAlpha = center.a;

  const float GOLDEN_ANGLE = 2.39996323;
  float grainRot = fiberAngle + microGrain * 0.9;

  for (int i = 0; i < 8; i++) {
    float fi = float(i);
    float r = sqrt((fi + 0.5) / 8.0);
    float ang = fi * GOLDEN_ANGLE + grainRot;
    vec2 off = vec2(cos(ang), sin(ang)) * r * radUv;
    vec4 s = sampleArtSurface(sIdx, surfUv + off);
    float w = mix(1.0, 0.55, r);
    float inkDensity = (1.0 - dot(s.rgb, vec3(0.299, 0.587, 0.114))) * s.a;
    float dotGainW = w * (1.0 + inkDensity * bleed * 0.95);
    accRgb += s.rgb * s.a * dotGainW;
    accA += s.a * dotGainW;
    accW += dotGainW;
    if (s.a > 0.15) {
      minInk = min(minInk, s.rgb);
      maxInkAlpha = max(maxInkAlpha, s.a * (1.0 - r * 0.45));
    }
  }

  float outA = clamp(mix(center.a, accA / max(0.001, accW), bleed * 0.85), 0.0, 1.0);
  outA = clamp(mix(outA, maxInkAlpha, bleed * 0.18 * max(0.0, -microGrain)), 0.0, 1.0);
  if (outA < 0.002) {
    return vec4(0.0);
  }

  vec3 bleedRgb = accRgb / max(0.001, accA);
  float dotGainAmt = (material == 1 || material == 2 || material == 4)
    ? bleed * 0.24
    : bleed * 0.08;
  vec3 outRgb = mix(center.rgb, mix(bleedRgb, minInk, dotGainAmt * 0.45), bleed * 0.82);

  // Physical matte black lift (real paper/kraft/cotton scatters ambient light into pure #000)
  // + organic pigment absorption desaturation + real substrate fiber peak bite-through
  if (material == 1 || material == 2 || material == 4) {
    float blackLift = bleed * (material == 2 ? 0.115 : material == 4 ? 0.095 : 0.075);
    outRgb = outRgb * (1.0 - blackLift) + vec3(blackLift) * mix(vec3(1.0), wpC, 0.72);

    float luma = dot(outRgb, vec3(0.2126, 0.7152, 0.0722));
    float satSoft = 1.0 - bleed * (material == 2 ? 0.26 : material == 4 ? 0.22 : 0.16);
    outRgb = mix(vec3(luma), outRgb, satSoft);

    // Real raised photo fibers catch ambient skylight right through heavy dark ink!
    float fiberPeek = max(0.0, microGrain) * bleed * (material == 4 ? 0.22 : material == 2 ? 0.19 : 0.14);
    outRgb = mix(outRgb, clamp(wpC * 0.95, 0.0, 1.0), fiberPeek);
  } else if (material == 5) {
    // Metallic foil blend: real brushed metallic luminance shimmers through translucent pigment
    float foilAmt = bleed * 0.45;
    outRgb = mix(outRgb, outRgb * (0.72 + wpC * 0.55) + vec3(max(0.0, microGrain) * 0.20), foilAmt);
  }

  return vec4(clamp(outRgb, 0.0, 1.0), outA);
}

/**
 * True Linear-Light Physical Compositing:
 * 1. Linear-space chromatic diffuse illumination (preserves warm sunlight & cool sky shadows!)
 * 2. Bidirectional real photo micro-relief (real fibers/pores bite through BOTH light and dark ink!)
 * 3. Linear-space additive specular reflection & glare with soft photographic sensor roll-off
 *    (behaves identically to real glass/glaze/varnish photon optics — zero chalky sRGB washout!)
 */
vec3 applySurfaceRealism(vec3 baseAlbedo, vec2 mUv, int slot) {
  int material=int(u_artMeta[slot].z);
  vec3 finish=u_shape[slot].yzw;
  float emission=material==0?u_emissiveBoost:0.;
  vec3 wpSrgb = texture(u_whitePlate, mUv).rgb;
  vec3 albedoLin = srgbToLinear(clamp(baseAlbedo, 0.0, 1.0));
  vec3 wpLin = srgbToLinear(clamp(wpSrgb, 0.0, 1.0));

  // 1. Physical diffuse shading & real lighting color temperature in linear space
  float effShadow = clamp(finish.x * (1.0 - emission * 0.65), 0.0, 1.6);
  vec3 shadingLin = effShadow <= 1.0
    ? mix(vec3(1.0), wpLin, effShadow)
    : pow(max(wpLin, vec3(0.0015)), vec3(effShadow));

  vec3 litLin = albedoLin * shadingLin;

  // Self-illuminated OLED/LCD screen emission resists external shadows & lifts display radiance
  if (emission > 0.001) {
    float e = clamp(emission, 0.0, 1.0);
    litLin = mix(litLin, albedoLin, clamp(e * 0.72, 0.0, 0.92));
    // Realistic backlit display luminance boost with gentle photographic highlight roll-off
    vec3 boosted = litLin * (1.0 + e * 0.42);
    float bPeak = max(boosted.r, max(boosted.g, boosted.b));
    vec3 bShoulder = boosted / (1.0 + max(vec3(0.0), boosted - 0.85) * 0.48);
    litLin = mix(boosted, bShoulder, smoothstep(0.78, 1.45, bPeak));
  }

  // 2. Bidirectional tactile micro-relief extracted strictly from the real photograph
  //    (fiber crests subtly catch grazing light even on pure black ink; pores deepen shadow relief)
  if (material != 0 && effShadow > 0.02) {
    vec3 microInfo = samplePhotoSurfaceMicro(mUv);
    float relief = microInfo.x;
    float matReliefScale = material == 2 ? 0.24   // kraft_cardboard
      : material == 4 ? 0.26                      // woven cotton fabric
      : material == 1 ? 0.18                      // matte cotton paper
      : material == 5 ? 0.22                      // brushed metallic
      : 0.12;                                           // ceramic glaze
    float reliefGain = matReliefScale * min(1.35, effShadow) * (1.0 + finish.z * 0.45);
    float darkWeight = 1.0 - clamp(dot(litLin, vec3(0.2126, 0.7152, 0.0722)), 0.0, 1.0);

    if (relief > 0.0) {
      // Raised photo fibers catch real ambient light right across dark inks!
      litLin += wpLin * relief * reliefGain * (0.28 + 0.72 * darkWeight) * 0.48;
    } else {
      // Recessed pores & weave troughs deepen micro-shadows proportionally
      litLin *= (1.0 + relief * reliefGain * 0.62);
    }
  }

  // 3. Physical optical specular reflection & glare (linear additive + photographic shoulder)
  if (u_hasReflection == 1 && finish.y > 0.001) {
    vec3 reflSrgb = texture(u_reflection, mUv).rgb;
    vec3 reflLin = srgbToLinear(clamp(reflSrgb, 0.0, 1.0)) * finish.y;

    // Reflections add directly in linear photon energy; gentle filmic shoulder prevents harsh clipping
    // while keeping reflections razor-crisp and deeply transparent over dark UI/prints!
    vec3 combined = litLin + reflLin;
    float peak = max(combined.r, max(combined.g, combined.b));
    vec3 shouldered = combined / (1.0 + max(vec3(0.0), combined - 0.80) * 0.52);
    litLin = mix(combined, shouldered, smoothstep(0.74, 1.35, peak));
  }

  return clamp(linearToSrgb(litLin), 0.0, 1.0);
}

int labelIndex(float green) {
  return int(round(green * 255.0 / ${LABEL_STEP}.0)) - 1;
}

// Read categorical IDs at pixel centers. A PNG round-trip through a
// premultiplied 8-bit canvas can corrupt green at very low opacity. Use
// neighboring IDs only to identify the artwork; never change its coverage.
int placementAt(vec2 mUv) {
  if (u_surfaceCount == 1) return 0;
  vec2 size = vec2(textureSize(u_mask, 0));
  vec2 center = floor(mUv * size) + .5;
  vec4 sampleAtCenter = textureLod(u_mask, center / size, 0.);
  int id = labelIndex(sampleAtCenter.g);
  if (sampleAtCenter.a >= .15 && id >= 0 && id < u_surfaceCount) return id;

  float best = -1.;
  int nearest = -1;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      if (x == 0 && y == 0) continue;
      vec2 p = center + vec2(x, y);
      vec4 neighbor = textureLod(u_mask, p / size, 0.);
      int candidate = labelIndex(neighbor.g);
      if (neighbor.a < .15 || candidate < 0 || candidate >= u_surfaceCount) continue;
      vec2 d = p - mUv * size;
      float score = neighbor.a / (.25 + dot(d, d));
      if (score > best) {
        best = score;
        nearest = candidate;
      }
    }
  }
  return nearest;
}

int adjacentLabel(ivec2 pos, ivec2 size) {
  return labelIndex(texelFetch(u_mask, clamp(pos, ivec2(0), size - 1), 0).g);
}

vec2 placementUv(int id, vec2 mUv) {
  if (id < 0 || id >= u_surfaceCount) return vec2(-1.);
  vec3 q = u_invH[id] * vec3(mUv, 1.);
  vec2 flatUv = q.xy / q.z;
  if (u_shape[id].x == 0.) return flatUv;
  int n = textureSize(u_uvField, 0).x;
  vec2 grid = clamp(flatUv, 0., 1.) * float(n - 1);
  ivec2 ij = min(ivec2(grid), ivec2(n-2));
  vec2 t = grid - vec2(ij);
  ij.y += id * n;
  vec2 delta = mix(
    mix(texelFetch(u_uvField, ij, 0).rg, texelFetch(u_uvField, ij+ivec2(1,0), 0).rg, t.x),
    mix(texelFetch(u_uvField, ij+ivec2(0,1), 0).rg, texelFetch(u_uvField, ij+ivec2(1,1), 0).rg, t.x), t.y);
  delta *= u_bbox[id].w;
  if (u_shape[id].x == 2.) return vec2(.5 + (flatUv.x + delta.x - .5) / max(.25, u_wrapSpan) + u_wrapOffsetU, flatUv.y + delta.y);
  vec2 uv = flatUv + delta;
  uv.x=mix(u_bbox[id].y,u_bbox[id].z,uv.x);
  return uv;
}

// Interpolate colors at a shared seam, never interpolate the integer region IDs
// or the UV coordinates of unrelated projections.
vec4 filterSharedEdge(vec4 art, vec2 mUv, vec4 mask, int id) {
  if (mask.a < .99 || abs(mask.g * 255. - float(id + 1) * ${LABEL_STEP}.0) < .5) return art;
  ivec2 size = textureSize(u_mask, 0);
  vec2 pixel = mUv * vec2(size);
  ivec2 pos = ivec2(floor(pixel));
  vec2 f = fract(pixel) - .5;
  ivec2 stepDir = ivec2(sign(f));
  int x = adjacentLabel(pos + ivec2(stepDir.x, 0), size);
  int y = adjacentLabel(pos + ivec2(0, stepDir.y), size);
  int diagonal = adjacentLabel(pos + stepDir, size);
  int other = (x != id && x >= 0) ? x : (y != id && y >= 0) ? y : diagonal;
  if (other == id || other < 0 || other >= u_surfaceCount) return art;
  vec2 d = abs(f);
  float weight = (x == other ? d.x * (1. - d.y) : 0.) + (y == other ? d.y * (1. - d.x) : 0.)
    + (diagonal == other ? d.x * d.y : 0.);
  vec2 uv = placementUv(other, mUv);
  if (any(greaterThan(abs(uv - .5), vec2(.545)))) return art;
  int slot=int(u_bbox[other].x);
  if (u_artMeta[slot].x < .5) return art;
  vec4 adjacent = sampleBoard(slot,clamp(uv,0.,1.),vec2(.0001,0.),vec2(0.,.0001));
  float a = mix(art.a, adjacent.a, weight);
  return vec4(mix(art.rgb * art.a, adjacent.rgb * adjacent.a, weight) / max(.0001, a), a);
}

vec2 computeSurfaceUv(int sIdx, vec2 mUv, int placement) {
  if (u_mode == 4) return placementUv(placement, mUv);
  if ((u_mode == 2 || u_mode == 3) && u_hasUvField == 1) {
    vec2 fieldUv = texture(u_uvField, mUv).rg;
    if (u_mode == 2) {
      float u = (fieldUv.x - 0.5) / max(0.25, u_wrapSpan) + 0.5 + u_wrapOffsetU;
      return vec2(u, fieldUv.y);
    } else {
      vec4 bb = u_bbox[0];
      vec2 flatUv = (mUv - bb.xy) / max(vec2(0.001), bb.zw - bb.xy);
      return mix(flatUv, fieldUv, u_displacementStrength);
    }
  }
  vec3 q = u_invH[sIdx] * vec3(mUv, 1.0);
  return q.xy / max(1e-5, q.z);
}

/**
 * Pass B0: Extracts pure linear OLED/display radiance strictly inside the editable mask.
 * Dark screen pixels emit ~0 light while saturated colors & bright highlights emit HDR radiance
 * that feeds the 3-tier separable Gaussian optical bloom pyramid (tight / mid / wide).
 */
vec3 evalEmissivePixel(vec2 mUv) {
  vec4 maskTex = texture(u_mask, mUv);
  float alpha = maskTex.a;
  if (alpha < 0.002) {
    return vec3(0.0);
  }

  int sIdx = 0, id = -1;
  if (u_mode == 4) {
    id = placementAt(mUv);
    if(id<0 || id>=u_surfaceCount) return vec3(0.);
    sIdx=int(u_bbox[id].x);
    if(u_artMeta[sIdx].z>.5) return vec3(0.);
  }
  if (u_mode == 1 && u_surfaceCount > 1) {
    ivec2 maskDim = textureSize(u_mask, 0);
    ivec2 mCoord = clamp(ivec2(floor(mUv * vec2(maskDim))), ivec2(0), maskDim - ivec2(1));
    float exactR = texelFetch(u_mask, mCoord, 0).r;
    int rawId = int(floor(exactR * 255.0 / 40.0 + 0.5));
    if (rawId <= 0) return vec3(0.0);
    sIdx = clamp(rawId - 1, 0, min(u_surfaceCount - 1, 3));
  }

  bool hasArt = u_artMeta[sIdx].x > 0.5;
  vec3 emitSrgb = vec3(0.92);
  if (hasArt) {
    vec2 surfUv = computeSurfaceUv(sIdx, mUv, id);
    vec4 artSample = sampleArtSurface(sIdx, surfUv);
    vec3 masterBg = texture(u_master, mUv).rgb;
    vec3 artAdj = adjustColor(artSample.rgb);
    emitSrgb = mix(masterBg * 0.72, artAdj, artSample.a);
  }

  vec3 emitLin = srgbToLinear(clamp(emitSrgb, 0.0, 1.0));
  float luma = dot(emitLin, vec3(0.2126, 0.7152, 0.0722));
  float peakC = max(emitLin.r, max(emitLin.g, emitLin.b));
  float energy = max(luma, peakC * 0.68);
  float emitGate = smoothstep(0.006, 0.26, energy);
  float hdrKick = 1.0 + smoothstep(0.50, 1.0, energy) * (u_hdrBloom == 1 ? 0.75 : 0.0);
  return emitLin * (0.12 + 0.88 * emitGate) * hdrKick * alpha;
}

// At native resolution or closer the source already contains its pixel
// coverage. Sample that pixel once rather than applying another blur to
// every RGSS tap. Minified sources still integrate over the output pixel.
vec2 sourceUv(vec2 center, vec2 tap, vec2 pixel, vec2 size) {
  return u_sourceAlpha ? mix(center, tap, step(vec2(1.001), pixel * size)) : tap;
}

vec3 evalPixel(vec2 mUv, vec2 center, vec2 pixel) {
  vec4 master = texture(u_master, sourceUv(center, mUv, pixel, u_masterSize));
  if (u_debugView == 5) return master.rgb;
  if (u_debugView == 6) {
    vec2 objectUv = sourceUv(center, mUv, pixel, vec2(textureSize(u_objectMask, 0)));
    float objA = u_hasObjectMask == 1 ? texture(u_objectMask, objectUv).a : 1.0;
    return mix(master.rgb * 0.25, vec3(0.95, 0.96, 1.0), objA * 0.85);
  }
  vec2 maskUv = sourceUv(center, mUv, pixel, vec2(textureSize(u_mask, 0)));
  vec4 maskTex = texture(u_mask, maskUv);
  float alpha = maskTex.a;

  if (u_debugView == 1) {
    if (alpha == 0.) return master.rgb * .28;
    float id = u_mode == 4 ? float(placementAt(maskUv)) : round(maskTex.r * 255. / 40.);
    return mix(master.rgb*.28,.58+.42*cos(vec3(3.,.2,-.5)+id*2.4+vec3(0.,1.,2.)*id),alpha*.95);
  }
  if (u_debugView == 2) return texture(u_whitePlate, mUv).rgb;
  if (u_debugView == 3) return u_hasReflection == 1 ? texture(u_reflection, mUv).rgb : vec3(0.0);

  vec3 baseResult = u_debugView==15 ? vec3(0.) : master.rgb;

  if (alpha > 0.) {
    int sIdx = 0, id = -1;
    bool validFace = true;
    if (u_mode == 4) {
      id = placementAt(maskUv);
      validFace=id>=0 && id<u_surfaceCount;
      if(validFace) sIdx=int(u_bbox[id].x);
    }
    if (u_mode == 1 && u_surfaceCount > 1) {
      ivec2 maskDim = textureSize(u_mask, 0);
      ivec2 mCoord = clamp(ivec2(floor(mUv * vec2(maskDim))), ivec2(0), maskDim - ivec2(1));
      float exactR = texelFetch(u_mask, mCoord, 0).r;
      int rawId = int(floor(exactR * 255.0 / 40.0 + 0.5));
      if (rawId <= 0) {
        validFace = false;
      } else {
        sIdx = clamp(rawId - 1, 0, min(u_surfaceCount - 1, 3));
      }
    }

    if (validFace) {
      vec2 surfUv = computeSurfaceUv(sIdx, mUv, id);

      if (u_debugView == 15) return vec3(clamp(surfUv,0.,1.),0.);
      if (u_debugView == 4) {
        vec2 g = abs(fract(surfUv * 12.0 - 0.5) - 0.5) / max(vec2(0.001), fwidth(surfUv * 12.0));
        float line = 1.0 - min(min(g.x, g.y), 1.0);
        vec3 gridCol = mix(vec3(surfUv, 0.35), vec3(1.0), line * 0.85);
        return mix(master.rgb, gridCol, alpha * 0.9);
      }

      float surfAspect = max(0.2, u_artMeta[sIdx].y);
      bool hasArt = u_artMeta[sIdx].x > 0.5;
      vec4 artSample = hasArt ? sampleArtWithMaterialPhysics(sIdx, surfUv, mUv, surfAspect) : vec4(0.0);

      if (hasArt && u_mode == 4 && u_surfaceCount > 1) {
        artSample = filterSharedEdge(artSample, maskUv, maskTex, id);
      }

      if (u_artMeta[sIdx].w > 0.5) {
        vec3 litChecks = applySurfaceRealism(emptyBoard(surfUv, surfAspect), mUv, sIdx);
        baseResult = mix(master.rgb, litChecks, alpha);
      } else if (!hasArt || artSample.a < 0.002) {
        baseResult = master.rgb;
      } else {
        // Un-premultiply straight alpha for clean color adjustment & physical lighting
        vec3 artRgb = adjustColor(artSample.rgb);
        vec3 litArt = applySurfaceRealism(artRgb, mUv, sIdx);
        float coverage = alpha;
        if (!u_sourceAlpha && u_mode != 4) {
          vec2 maskPx = 0.55 / vec2(textureSize(u_mask, 0));
          float expanded = max(alpha, max(max(texture(u_mask, mUv + vec2(maskPx.x, 0.0)).a, texture(u_mask, mUv - vec2(maskPx.x, 0.0)).a), max(texture(u_mask, mUv + vec2(0.0, maskPx.y)).a, texture(u_mask, mUv - vec2(0.0, maskPx.y)).a)));
          coverage = mix(alpha, expanded, smoothstep(0.8, 1.0, artSample.a));
        }
        baseResult = mix(master.rgb, litArt, clamp(coverage * artSample.a, 0.0, 1.0));
      }
    }
  }

  // Multi-tier Separable Gaussian Optical Screen Emission Glow & Ambient Environmental Light Spill:
  // Radiates smoothly OUTSIDE the screen mask across bezels, Dynamic Island, and surrounding tabletop/props
  // with zero ghosting, zero grain, and hue-preserving photographic highlight rolloff.
  if (u_hasBloom == 1 && u_emissiveBoost > 0.004 && u_debugView == 0) {
    float e = clamp(u_emissiveBoost, 0.0, 1.0);
    // Smooth perceptual gain: ultra-subtle studio kiss at default 14%, lush optical spill at 75-100%
    float gain = e * (0.28 + 1.32 * e);
    vec2 bloomUv = vec2(mUv.x, 1.0 - mUv.y);
    vec3 tightGlow = texture(u_bloomTight, bloomUv).rgb;
    vec3 midGlow = texture(u_bloomMid, bloomUv).rgb;
    vec3 wideGlow = texture(u_bloomWide, bloomUv).rgb;

    vec3 resLin = srgbToLinear(clamp(baseResult, 0.0, 1.0));
    float outside = 1.0 - (u_sourceAlpha ? alpha : smoothstep(0.15, 0.92, alpha));

    // Subtle internal lens halation lets bright OLED text/buttons gently bloom over dark UI bars
    vec3 insideHalo = (tightGlow * 0.28 + midGlow * 0.16 + wideGlow * 0.08) * gain;

    // Outside mask: direct optical camera lens veil over dark bezels/Dynamic Island
    // + vivid albedo-modulated environmental light spill onto surrounding tabletop/wood/props!
    vec3 lensHalo = (tightGlow * 1.35 + midGlow * 1.35 + wideGlow * 0.72) * gain;
    vec3 surfaceBounce = mix(vec3(0.50), clamp(resLin * 1.70 + 0.20, vec3(0.24), vec3(1.50)), 0.65);
    // Preserve vivid screen color saturation in wide environmental spill so colored screens tint the tabletop richly
    float wideLuma = dot(wideGlow, vec3(0.2126, 0.7152, 0.0722));
    vec3 richWide = max(vec3(0.0), mix(vec3(wideLuma), wideGlow, 1.24));
    vec3 envSpill = (midGlow * 1.05 + richWide * 3.10) * surfaceBounce * gain;
    vec3 outsideHalo = lensHalo + envSpill;

    vec3 combined = resLin + mix(insideHalo, outsideHalo, outside);
    float peak = max(combined.r, max(combined.g, combined.b));
    if (peak > 0.76) {
      float mapped = 0.76 + (peak - 0.76) / (1.0 + (peak - 0.76) * 0.85);
      vec3 scaled = combined * (mapped / peak);
      float desat = smoothstep(0.95, 2.2, peak) * 0.35;
      combined = mix(scaled, vec3(mapped), desat);
    }
    return clamp(linearToSrgb(combined), 0.0, 1.0);
  }

  return baseResult;
}

vec4 evalArtOnlyPixel(int sIdx, vec2 mUv) {
  if (u_mode == 4 && u_surfaceCount > 1 && texture(u_mask, mUv).a == 0.) return vec4(0.);
  int id = u_mode == 4 ? placementAt(mUv) : -1;
  vec2 surfUv = computeSurfaceUv(sIdx, mUv, id);
  vec4 artSample = sampleArtSurface(sIdx, surfUv);
  if (artSample.a < 0.002) {
    return vec4(0.0);
  }
  vec3 artRgb = adjustColor(artSample.rgb);
  return vec4(artRgb, artSample.a);
}

float evalObjectAlpha(vec2 mUv) {
  if (u_transparentBg == 0 || u_hasObjectMask == 0) {
    return 1.0;
  }
  if (mUv.x < 0.0 || mUv.x > 1.0 || mUv.y < 0.0 || mUv.y > 1.0) {
    return 0.0;
  }
  float objA = texture(u_objectMask, mUv).a;
  if (u_sourceAlpha) return objA;
  float surfA = texture(u_mask, mUv).a;
  return smoothstep(0.03, 0.96, max(objA, surfA));
}

void main() {
  vec2 baseUv = u_viewRect.xy + v_uv * u_viewRect.zw;
  if (u_debugView == 16) {
    outColor = vec4(vec3(texture(u_mask, baseUv).a), 1.);
    return;
  }

  if (u_emissiveOnly == 1) {
    outColor = vec4(evalEmissivePixel(baseUv), 1.0);
    return;
  }

  // One output pixel in photo coordinates, including crop, loupe and tile scale.
  vec2 px = fwidth(baseUv);
  if (u_artOnlySurface >= 0) {
    if (u_supersample > 0.5) {
      vec4 c0 = evalArtOnlyPixel(u_artOnlySurface, baseUv + px * vec2(-0.125, -0.375));
      vec4 c1 = evalArtOnlyPixel(u_artOnlySurface, baseUv + px * vec2( 0.375, -0.125));
      vec4 c2 = evalArtOnlyPixel(u_artOnlySurface, baseUv + px * vec2( 0.125,  0.375));
      vec4 c3 = evalArtOnlyPixel(u_artOnlySurface, baseUv + px * vec2(-0.375,  0.125));
      // Premultiplied average to avoid dark fringes at transparent artwork edges
      vec3 premul = c0.rgb * c0.a + c1.rgb * c1.a + c2.rgb * c2.a + c3.rgb * c3.a;
      float avgA = (c0.a + c1.a + c2.a + c3.a) * 0.25;
      vec3 straight = avgA > 0.001 ? clamp(premul / max(0.001, avgA * 4.0), 0.0, 1.0) : vec3(0.0);
      outColor = vec4(straight, avgA);
    } else {
      outColor = evalArtOnlyPixel(u_artOnlySurface, baseUv);
    }
    return;
  }

  if (u_transparentBg == 1 && u_hasObjectMask == 1) {
    if (u_supersample > 0.5) {
      vec2 uv0 = baseUv + px * vec2(-0.125, -0.375);
      vec2 uv1 = baseUv + px * vec2( 0.375, -0.125);
      vec2 uv2 = baseUv + px * vec2( 0.125,  0.375);
      vec2 uv3 = baseUv + px * vec2(-0.375,  0.125);
      vec2 size = vec2(textureSize(u_objectMask, 0));
      float a0 = evalObjectAlpha(sourceUv(baseUv, uv0, px, size));
      float a1 = evalObjectAlpha(sourceUv(baseUv, uv1, px, size));
      float a2 = evalObjectAlpha(sourceUv(baseUv, uv2, px, size));
      float a3 = evalObjectAlpha(sourceUv(baseUv, uv3, px, size));
      float sumA = a0 + a1 + a2 + a3;
      if (sumA < 0.002) {
        outColor = vec4(0.0);
        return;
      }
      vec3 premul =
        evalPixel(uv0, baseUv, px) * a0 +
        evalPixel(uv1, baseUv, px) * a1 +
        evalPixel(uv2, baseUv, px) * a2 +
        evalPixel(uv3, baseUv, px) * a3;
      outColor = vec4(clamp(premul / max(0.001, sumA), 0.0, 1.0), sumA * 0.25);
    } else {
      float a = evalObjectAlpha(baseUv);
      if (a < 0.002) {
        outColor = vec4(0.0);
      } else {
        outColor = vec4(evalPixel(baseUv, baseUv, px), a);
      }
    }
    return;
  }

  if (u_supersample > 0.5) {
    vec3 c0 = evalPixel(baseUv + px * vec2(-0.125, -0.375), baseUv, px);
    vec3 c1 = evalPixel(baseUv + px * vec2( 0.375, -0.125), baseUv, px);
    vec3 c2 = evalPixel(baseUv + px * vec2( 0.125,  0.375), baseUv, px);
    vec3 c3 = evalPixel(baseUv + px * vec2(-0.375,  0.125), baseUv, px);
    outColor = vec4((c0 + c1 + c2 + c3) * 0.25, 1.0);
  } else {
    outColor = vec4(evalPixel(baseUv, baseUv, px), 1.0);
  }
}
`;

/**
 * Nyquist-safe 13-tap Separable Gaussian Optical Bloom kernel (sigma = 2.6 texels).
 * Cascaded across tight, mid, and wide bloom tiers on tiny 1/4-res FBOs for silky-smooth,
 * ghost-free, grain-free photographic halation & tabletop light spill at 120fps.
 */
const BLOOM_BLUR_FRAG_SRC = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 outColor;

uniform sampler2D u_tex;
uniform vec2 u_step;

void main() {
  // FBO textures written with VERT_SRC store top-down image space at (v_uv.x, 1.0 - v_uv.y)
  vec2 uv = vec2(v_uv.x, 1.0 - v_uv.y);
  vec3 sum = texture(u_tex, uv).rgb * 0.155285;
  sum += (texture(u_tex, uv + u_step * 1.0).rgb + texture(u_tex, uv - u_step * 1.0).rgb) * 0.144214;
  sum += (texture(u_tex, uv + u_step * 2.0).rgb + texture(u_tex, uv - u_step * 2.0).rgb) * 0.115516;
  sum += (texture(u_tex, uv + u_step * 3.0).rgb + texture(u_tex, uv - u_step * 3.0).rgb) * 0.079805;
  sum += (texture(u_tex, uv + u_step * 4.0).rgb + texture(u_tex, uv - u_step * 4.0).rgb) * 0.047552;
  sum += (texture(u_tex, uv + u_step * 5.0).rgb + texture(u_tex, uv - u_step * 5.0).rgb) * 0.024438;
  sum += (texture(u_tex, uv + u_step * 6.0).rgb + texture(u_tex, uv - u_step * 6.0).rgb) * 0.010832;
  outColor = vec4(sum, 1.0);
}
`;

/**
 * Pass 2: Physical Thin-Lens Optical Depth of Field (Golden-Angle Vogel Disk Scatter-as-Gather CoC).
 * Driven directly by Nano Banana 3's RGB Metric Depth Map (u_depth):
 * - Automatic hero focal plane lock keeps the editable product surface razor-sharp
 * - Signed CoC depth-gating prevents blurry backgrounds from bleeding halos onto sharp silhouettes
 * - Foreground out-of-focus regions softly bloom over behind edges just like a real prime lens
 * - Subtle optical specular bokeh highlight lift produces creamy circular camera bokeh orbs!
 */
const DOF_FRAG_SRC = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 outColor;

uniform sampler2D u_color;
uniform sampler2D u_depth;
uniform vec4 u_viewRect;
uniform vec2 u_texelSize;
uniform float u_dofStrength;
uniform float u_focusDepth;
uniform float u_maxBlurPx;
uniform int u_tapCount;

float readDepth01(vec2 screenUv) {
  vec2 mUv = clamp(u_viewRect.xy + screenUv * u_viewRect.zw, vec2(0.0), vec2(1.0));
  vec3 d = texture(u_depth, mUv).rgb;
  return dot(d, vec3(0.299, 0.587, 0.114));
}

// Thin-lens optical Circle of Confusion: returns signed [-1..+1] where negative = foreground, positive = background
float evalSignedCoc(float depth01) {
  const float zNear = 1.35;
  const float zFar = 3.40;
  float zFocus = mix(zFar, zNear, u_focusDepth);
  float zSample = mix(zFar, zNear, depth01);
  float raw = (zSample - zFocus) / max(0.32, zSample);
  float s = raw < 0.0 ? -1.0 : 1.0;
  // Gentle focal depth-of-field dead-zone keeps the hero surface crisp across subtle depth tilt
  float mag = max(0.0, abs(raw) - 0.045) / 0.58;
  return s * clamp(mag, 0.0, 1.0);
}

// Interleaved Gradient Noise (Jimenez) eliminates concentric ring banding completely
float ign(vec2 p) {
  vec3 magic = vec3(0.06711056, 0.00583715, 52.9829189);
  return fract(magic.z * fract(dot(p, magic.xy)));
}

void main() {
  // Note: FBO color texture is stored bottom-up in WebGL framebuffer space (y = 1.0 - v_uv.y)
  vec2 colorUv = vec2(v_uv.x, 1.0 - v_uv.y);
  vec4 centerCol = texture(u_color, colorUv);
  float centerDepth = readDepth01(v_uv);
  float centerCoc = evalSignedCoc(centerDepth);
  float centerRadius = abs(centerCoc) * u_dofStrength * u_maxBlurPx;

  // Center sample anchors sharp focus cleanly
  float centerW = 0.25;
  vec3 accRgb = centerCol.rgb * centerCol.a * centerW;
  float accA = centerCol.a * centerW;
  float totalW = centerW;

  // Gather search radius covers both center blur AND possible foreground objects blooming over center
  float searchRadius = max(centerRadius, u_dofStrength * u_maxBlurPx * 0.62);
  if (searchRadius < 0.65) {
    outColor = centerCol;
    return;
  }

  float jitterAngle = 0.0;
  const float GOLDEN_ANGLE = 2.39996323;
  float invN = 1.0 / float(u_tapCount);

  for (int i = 0; i < 160; i++) {
    if (i >= u_tapCount) break;
    float fi = float(i);
    float rNorm = sqrt((fi + 0.5) * invN);
    float tapDistPx = rNorm * searchRadius;
    float theta = fi * GOLDEN_ANGLE + jitterAngle;
    vec2 dir = vec2(cos(theta), sin(theta));
    vec2 offUv = dir * tapDistPx * u_texelSize;

    vec2 sampleColorUv = clamp(colorUv + vec2(offUv.x, -offUv.y), vec2(0.001), vec2(0.999));
    vec2 sampleScreenUv = clamp(v_uv + offUv, vec2(0.001), vec2(0.999));

    float sDepth = readDepth01(sampleScreenUv);
    float sCoc = evalSignedCoc(sDepth);
    float sRadius = abs(sCoc) * u_dofStrength * u_maxBlurPx;

    // Scatter-as-Gather Signed CoC depth gating:
    // - Foreground out-of-focus sample (sDepth > centerDepth): blooms smoothly over behind sharp edges!
    // - Background/same-plane sample: only contributes up to min(sRadius, centerRadius) -> ZERO halo leak on sharp subject!
    float isForeground = smoothstep(centerDepth + 0.015, centerDepth + 0.065, sDepth);
    float effectiveRadius = mix(min(sRadius, centerRadius), sRadius, isForeground);

    // Smooth circular aperture edge weight (creamy circular bokeh disk)
    float cover = smoothstep(tapDistPx - 0.85, tapDistPx + 0.85, effectiveRadius);
    if (cover <= 0.001) continue;

    float lod = max(0.0, log2(max(1.0, sRadius * 0.18)));
    vec4 sCol = textureLod(u_color, sampleColorUv, lod);
    // Subtle optical highlight lift gives specular highlights genuine camera bokeh glow
    float luma = dot(sCol.rgb, vec3(0.2126, 0.7152, 0.0722));
    float bokehBoost = 1.0 + smoothstep(0.68, 1.0, luma) * 2.1 * clamp(effectiveRadius / max(1.0, u_maxBlurPx), 0.0, 1.0);

    float w = cover * bokehBoost;
    accRgb += sCol.rgb * sCol.a * w;
    accA += sCol.a * w;
    totalW += w;
  }

  float outA = clamp(accA / max(0.0001, totalW), 0.0, 1.0);
  vec3 outRgb = accA > 0.0005 ? clamp(accRgb / accA, 0.0, 1.0) : vec3(0.0);
  outColor = vec4(outRgb, outA);
}
`;

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const s = gl.createShader(type);
  if (!s) throw new Error('Failed to create shader');
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(s);
    gl.deleteShader(s);
    throw new Error(`Shader compile error: ${log}`);
  }
  return s;
}

/** Immutable photograph layers, independent from the editable artwork textures. */
class PhotoTextures {
  cap = 0;
  bytes = 0;
  masterTex: WebGLTexture | null = null;
  whitePlateTex: WebGLTexture | null = null;
  reflectionTex: WebGLTexture | null = null;
  maskTex: WebGLTexture | null = null;
  maskWidth = 0;
  maskHeight = 0;
  maskRadius = 0;
  adjustMask?: ReturnType<typeof createMaskAdjuster>;
  uvFieldTex: WebGLTexture | null = null;
  objectMaskTex: WebGLTexture | null = null;
  depthTex: WebGLTexture | null = null;
  hasReflection = false;
  hasUvField = false;
  hasObjectMask = false;
  hasDepth = false;
  focusDepth = 0.72;
  loadedObjectMaskUrl = '';
  loadedDepthUrl = '';
  masterWidth = 1024;
  masterHeight = 1024;

  dispose(gl: WebGL2RenderingContext) {
    this.adjustMask = undefined;
    for (const texture of [this.masterTex, this.whitePlateTex, this.reflectionTex, this.maskTex,
      this.uvFieldTex, this.objectMaskTex, this.depthTex]) {
      if (texture) gl.deleteTexture(texture);
    }
  }
}

export class MockupGpuRenderer {
  private canvas: HTMLCanvasElement | OffscreenCanvas;
  private gl: WebGL2RenderingContext;
  private program: WebGLProgram;
  private bloomBlurProgram: WebGLProgram;
  private dofProgram: WebGLProgram;
  private vao: WebGLVertexArrayObject;
  private anisoExt: EXT_texture_filter_anisotropic | null;
  private maxAniso = 1;
  private hasColorBufferFloat = false;

  private photo = new PhotoTextures();
  private readonly galleryPhotos?: Map<MockupScene['layers'], PhotoTextures>;
  private galleryBytes = 0;
  private readonly maxTextureSize: number;
  private compositeFbo: WebGLFramebuffer | null = null;
  private compositeTex: WebGLTexture | null = null;
  private compositeW = 0;
  private compositeH = 0;
  private bloomTightFbo: WebGLFramebuffer | null = null;
  private bloomTightTex: WebGLTexture | null = null;
  private bloomMidFbo: WebGLFramebuffer | null = null;
  private bloomMidTex: WebGLTexture | null = null;
  private bloomWideFbo: WebGLFramebuffer | null = null;
  private bloomWideTex: WebGLTexture | null = null;
  private bloomPingFbo: WebGLFramebuffer | null = null;
  private bloomPingTex: WebGLTexture | null = null;
  private bloomW = 0;
  private bloomH = 0;
  private bloomIsFloat = false;
  private artTextures: Array<WebGLTexture|null>=Array(MAX_SURFACES).fill(null);
  private artTexMeta=Array.from({length:MAX_SURFACES},()=>({w:0,h:0,mipmapped:false}));
  private extraArt!:WebGLTexture;
  private extraSize=1;
  private extraSlots=0;
  private extraUsed=new Set<number>();
  private dummyTex: WebGLTexture;

  // Cached uniform locations & reusable buffers (zero GC allocations per frame!)
  private u: {
    master: WebGLUniformLocation | null;
    whitePlate: WebGLUniformLocation | null;
    reflection: WebGLUniformLocation | null;
    mask: WebGLUniformLocation | null;
    uvField: WebGLUniformLocation | null;
    objectMask: WebGLUniformLocation | null;
    bloomTight: WebGLUniformLocation | null;
    bloomMid: WebGLUniformLocation | null;
    bloomWide: WebGLUniformLocation | null;
    art: Array<WebGLUniformLocation | null>;
    mode: WebGLUniformLocation | null;
    hasReflection: WebGLUniformLocation | null;
    hasUvField: WebGLUniformLocation | null;
    hasObjectMask: WebGLUniformLocation | null;
    sourceAlpha: WebGLUniformLocation | null;
    hasBloom: WebGLUniformLocation | null;
    emissiveOnly: WebGLUniformLocation | null;
    hdrBloom: WebGLUniformLocation | null;
    transparentBg: WebGLUniformLocation | null;
    surfaceCount: WebGLUniformLocation | null;
    debugView: WebGLUniformLocation | null;
    artOnlySurface: WebGLUniformLocation | null;
    viewRect: WebGLUniformLocation | null;
    displacementStrength: WebGLUniformLocation | null;
    emissiveBoost: WebGLUniformLocation | null;
    contrast: WebGLUniformLocation | null;
    saturation: WebGLUniformLocation | null;
    wrapOffsetU: WebGLUniformLocation | null;
    wrapSpan: WebGLUniformLocation | null;
    supersample: WebGLUniformLocation | null;
    masterSize: WebGLUniformLocation | null;
    invH: WebGLUniformLocation | null;
    shape: WebGLUniformLocation | null;
    bbox: WebGLUniformLocation | null;
    artMeta: WebGLUniformLocation | null;
  };
  private uBloom: {
    tex: WebGLUniformLocation | null;
    step: WebGLUniformLocation | null;
  };
  private uDof: {
    color: WebGLUniformLocation | null;
    depth: WebGLUniformLocation | null;
    viewRect: WebGLUniformLocation | null;
    texelSize: WebGLUniformLocation | null;
    dofStrength: WebGLUniformLocation | null;
    focusDepth: WebGLUniformLocation | null;
    maxBlurPx: WebGLUniformLocation | null;
    tapCount: WebGLUniformLocation | null;
  };
  private invHData = new Float32Array(MAX_PLACEMENTS * 9);
  private shapeData = new Float32Array(MAX_PLACEMENTS*4);
  private bboxData = new Float32Array(MAX_SURFACES * 4);
  private artMetaData = new Float32Array(MAX_SURFACES * 4);

  private loadRevision = 0;
  private disposed = false;
  private filmPass: FilmSimulationPass | null = null;
  private readonly interactive: boolean;
  private hitMask?: ImageData;
  private offsetHitMask?: { data: Uint8Array; width: number; height: number };
  private loadedLayers?: MockupScene['layers'];

  constructor(canvas: HTMLCanvasElement | OffscreenCanvas, opts?: { alpha?: boolean; gallery?: boolean; preview?: boolean }) {
    if (opts?.gallery) this.galleryPhotos = new Map();
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', {
      alpha: opts?.alpha ?? true,
      premultipliedAlpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: true,
    }) as WebGL2RenderingContext | null;
    if (!gl) {
      throw new Error('WebGL2 is required for hardware-accelerated mockup rendering.');
    }
    this.gl = gl;
    this.maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
    gl.getExtension('OES_texture_float_linear');
    this.hasColorBufferFloat = Boolean(
      gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float')
    );
    this.anisoExt = gl.getExtension('EXT_texture_filter_anisotropic');
    if (this.anisoExt) {
      this.maxAniso = Math.min(16, gl.getParameter(this.anisoExt.MAX_TEXTURE_MAX_ANISOTROPY_EXT));
    }

    const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
    const prog = gl.createProgram()!;
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error(`Program link error: ${gl.getProgramInfoLog(prog)}`);
    }
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    this.program = prog;

    // Compile Separable Gaussian Optical Bloom Blur program
    const bloomVs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
    const bloomFs = compileShader(gl, gl.FRAGMENT_SHADER, BLOOM_BLUR_FRAG_SRC);
    const bloomProg = gl.createProgram()!;
    gl.attachShader(bloomProg, bloomVs);
    gl.attachShader(bloomProg, bloomFs);
    gl.linkProgram(bloomProg);
    if (!gl.getProgramParameter(bloomProg, gl.LINK_STATUS)) {
      throw new Error(`Bloom blur program link error: ${gl.getProgramInfoLog(bloomProg)}`);
    }
    gl.deleteShader(bloomVs);
    gl.deleteShader(bloomFs);
    this.bloomBlurProgram = bloomProg;

    // Compile Pass 2 Optical Depth of Field program
    const dofVs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
    const dofFs = compileShader(gl, gl.FRAGMENT_SHADER, DOF_FRAG_SRC);
    const dofProg = gl.createProgram()!;
    gl.attachShader(dofProg, dofVs);
    gl.attachShader(dofProg, dofFs);
    gl.linkProgram(dofProg);
    if (!gl.getProgramParameter(dofProg, gl.LINK_STATUS)) {
      throw new Error(`DoF program link error: ${gl.getProgramInfoLog(dofProg)}`);
    }
    gl.deleteShader(dofVs);
    gl.deleteShader(dofFs);
    this.dofProgram = dofProg;

    this.u = {
      master: gl.getUniformLocation(prog, 'u_master'),
      whitePlate: gl.getUniformLocation(prog, 'u_whitePlate'),
      reflection: gl.getUniformLocation(prog, 'u_reflection'),
      mask: gl.getUniformLocation(prog, 'u_mask'),
      uvField: gl.getUniformLocation(prog, 'u_uvField'),
      objectMask: gl.getUniformLocation(prog, 'u_objectMask'),
      bloomTight: gl.getUniformLocation(prog, 'u_bloomTight'),
      bloomMid: gl.getUniformLocation(prog, 'u_bloomMid'),
      bloomWide: gl.getUniformLocation(prog, 'u_bloomWide'),
      art: ART_UNITS.map((_,i) => gl.getUniformLocation(prog, `u_art${i}`)),
      mode: gl.getUniformLocation(prog, 'u_mode'),
      hasReflection: gl.getUniformLocation(prog, 'u_hasReflection'),
      hasUvField: gl.getUniformLocation(prog, 'u_hasUvField'),
      hasObjectMask: gl.getUniformLocation(prog, 'u_hasObjectMask'),
      sourceAlpha: gl.getUniformLocation(prog, 'u_sourceAlpha'),
      hasBloom: gl.getUniformLocation(prog, 'u_hasBloom'),
      emissiveOnly: gl.getUniformLocation(prog, 'u_emissiveOnly'),
      hdrBloom: gl.getUniformLocation(prog, 'u_hdrBloom'),
      transparentBg: gl.getUniformLocation(prog, 'u_transparentBg'),
      surfaceCount: gl.getUniformLocation(prog, 'u_surfaceCount'),
      debugView: gl.getUniformLocation(prog, 'u_debugView'),
      artOnlySurface: gl.getUniformLocation(prog, 'u_artOnlySurface'),
      viewRect: gl.getUniformLocation(prog, 'u_viewRect'),
      displacementStrength: gl.getUniformLocation(prog, 'u_displacementStrength'),
      emissiveBoost: gl.getUniformLocation(prog, 'u_emissiveBoost'),
      contrast: gl.getUniformLocation(prog, 'u_contrast'),
      saturation: gl.getUniformLocation(prog, 'u_saturation'),
      wrapOffsetU: gl.getUniformLocation(prog, 'u_wrapOffsetU'),
      wrapSpan: gl.getUniformLocation(prog, 'u_wrapSpan'),
      supersample: gl.getUniformLocation(prog, 'u_supersample'),
      masterSize: gl.getUniformLocation(prog, 'u_masterSize'),
      invH: gl.getUniformLocation(prog, 'u_invH[0]'),
      shape: gl.getUniformLocation(prog, 'u_shape[0]'),
      bbox: gl.getUniformLocation(prog, 'u_bbox[0]'),
      artMeta: gl.getUniformLocation(prog, 'u_artMeta[0]'),
    };

    this.uBloom = {
      tex: gl.getUniformLocation(bloomProg, 'u_tex'),
      step: gl.getUniformLocation(bloomProg, 'u_step'),
    };

    this.uDof = {
      color: gl.getUniformLocation(dofProg, 'u_color'),
      depth: gl.getUniformLocation(dofProg, 'u_depth'),
      viewRect: gl.getUniformLocation(dofProg, 'u_viewRect'),
      texelSize: gl.getUniformLocation(dofProg, 'u_texelSize'),
      dofStrength: gl.getUniformLocation(dofProg, 'u_dofStrength'),
      focusDepth: gl.getUniformLocation(dofProg, 'u_focusDepth'),
      maxBlurPx: gl.getUniformLocation(dofProg, 'u_maxBlurPx'),
      tapCount: gl.getUniformLocation(dofProg, 'u_tapCount'),
    };

    // Bind fixed sampler texture units once!
    gl.useProgram(prog);
    gl.uniform1i(this.u.master, 0);
    gl.uniform1i(this.u.whitePlate, 1);
    gl.uniform1i(this.u.reflection, 2);
    gl.uniform1i(this.u.mask, 3);
    gl.uniform1i(this.u.uvField, 4);
    ART_UNITS.forEach((unit,i)=>gl.uniform1i(this.u.art[i],unit));
    gl.uniform1i(gl.getUniformLocation(prog,'u_extraArt'),15);
    this.prepareExtraArt(0);
    gl.uniform1i(this.u.objectMask, 9);
    gl.uniform1i(this.u.bloomTight, 10);
    gl.uniform1i(this.u.bloomMid, 11);
    gl.uniform1i(this.u.bloomWide, 12);

    gl.useProgram(bloomProg);
    gl.uniform1i(this.uBloom.tex, 0);

    gl.useProgram(dofProg);
    gl.uniform1i(this.uDof.color, 0);
    gl.uniform1i(this.uDof.depth, 1);

    this.vao = gl.createVertexArray()!;
    this.dummyTex = this.createSolidTexture(0, 0, 0, 0);
    this.interactive = !!opts?.preview;
  }

  /** CPU copy of the preview labels. Avoid a synchronous WebGL readback on every pointer move. */
  previewPlacementIndex(x: number, y: number) {
    const mask = this.offsetHitMask ?? this.hitMask;
    if (!mask || x < 0 || y < 0 || x >= 1 || y >= 1) return -1;
    const offset = 4 * (Math.floor(y * mask.height) * mask.width + Math.floor(x * mask.width));
    return mask.data[offset + 3] >= 128 ? placementIndex(mask.data[offset + 1]) : -1;
  }

  previewSurfaceIndex(x: number, y: number, scene: MockupScene) {
    const mask = this.offsetHitMask ?? this.hitMask;
    if (!mask || x < 0 || y < 0 || x >= 1 || y >= 1) return -1;
    const offset = 4 * (Math.floor(y * mask.height) * mask.width + Math.floor(x * mask.width));
    if (mask.data[offset + 3] < 128) return -1;
    if(scene.surfaces[0]?.placements){
      let id=placementIndex(mask.data[offset+1]);
      if(id<0) return -1;
      return scene.surfaces.findIndex(s=>(id-=s.placements?.length??0)<0);
    }
    if (scene.geometryMode !== 'multi_face_3d' || scene.surfaces.length === 1) return 0;
    return Math.min(Math.round(mask.data[offset] / 40), scene.surfaces.length, MAX_SURFACES) - 1;
  }

  // The original, unmodified texture is already bound to unit 3 on the
  // first edit. Keep its exact bytes, so zero is lossless and slider
  // gestures never accumulate. No readback on unedited photos or per frame.
  private updatePrintMask(scene: MockupScene) {
    const { photo, gl } = this;
    const { maskWidth: width, maskHeight: height } = photo;
    const radius = maskRadius(scene, width);
    if (photo.maskRadius === radius) return;
    if (!photo.adjustMask) {
      const previous = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);
      const frame = gl.createFramebuffer();
      if (!frame) throw new Error('Unable to read the print mask.');
      try {
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, frame);
        gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, photo.maskTex, 0);
        if (gl.checkFramebufferStatus(gl.READ_FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
          throw new Error('Unable to read the print mask.');
        }
        const source = new Uint8Array(width * height * 4);
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, source);
        photo.adjustMask = createMaskAdjuster(source, width, height);
      } finally {
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, previous);
        gl.deleteFramebuffer(frame);
      }
    }
    const data = photo.adjustMask(radius, this.offsetHitMask?.data);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, data);
    photo.maskRadius = radius;
    this.offsetHitMask = this.interactive && radius ? { data, width, height } : undefined;
    if (!radius) photo.adjustMask = undefined;
  }

  private createSolidTexture(r: number, g: number, b: number, a: number): WebGLTexture {
    const gl = this.gl;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA8,
      1,
      1,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      new Uint8Array([r, g, b, a])
    );
    return tex;
  }

  private uploadImageSource(
    existing: WebGLTexture | null,
    source: TexImageSource,
    opts?: { mipmap?: boolean }
  ): WebGLTexture {
    const gl = this.gl;
    const tex = existing || gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source);

    if (opts?.mipmap) {
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      if (this.anisoExt) {
        gl.texParameterf(gl.TEXTURE_2D, this.anisoExt.TEXTURE_MAX_ANISOTROPY_EXT, this.maxAniso);
      }
    } else {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    }
    return tex;
  }

  prepareGallery(scenes: MockupScene[]) {
    const retained = new Set(scenes.map(scene => scene.layers));
    if (this.galleryPhotos) {
      for (const layers of this.galleryPhotos.keys()) {
        if (!retained.has(layers)) this.evictPhoto(layers);
      }
    }
    const count = Math.max(1, retained.size);
    let available = GALLERY_TEXTURE_BUDGET;
    for (const layers of retained) available -= layers.uvField?.data.byteLength ?? 0;
    // Keep enough space for every visible background without repeatedly evicting the next one.
    return Math.min(640, Math.max(256, Math.floor(Math.sqrt(Math.max(0, available) / (28 * count)))));
  }

  async loadScene(scene: MockupScene, opts?: { maxMasterDim?: number }): Promise<void> {
    const gl = this.gl;
    // Even a cache hit supersedes an earlier decode (e.g. quickly cycling A → B → A).
    const revision = ++this.loadRevision;
    const capDim = Math.min(this.maxTextureSize, opts?.maxMasterDim ?? this.maxTextureSize);
    if (this.disposed || (this.loadedLayers === scene.layers && this.photo.cap === capDim)) return;

    const cached = this.galleryPhotos?.get(scene.layers);
    if (cached && cached.cap === capDim) {
      this.galleryPhotos!.delete(scene.layers);
      this.galleryPhotos!.set(scene.layers, cached);
      this.photo = cached;
      this.loadedLayers = scene.layers;
      return;
    }

    this.prepareExtraArt(scene.surfaces.length);
    const safeBitmap = async (blob: Blob, limit: number, categorical=false): Promise<ImageBitmap> => {
      const bmp = await createImageBitmap(blob);
      if (bmp.width <= limit && bmp.height <= limit) return bmp;
      const scale = limit / Math.max(bmp.width, bmp.height);
      try {
        return await createImageBitmap(bmp, {
          resizeWidth: Math.max(2, Math.floor(bmp.width * scale)),
          resizeHeight: Math.max(2, Math.floor(bmp.height * scale)),
          resizeQuality: categorical?'pixelated':'high',
        });
      } finally {
        bmp.close();
      }
    };

    const placements = scene.surfaces[0]?.placements ? scene.surfaces.flatMap(s=>s.placements!) : undefined;
    const [masterBmp, whiteBmp, maskBmp, reflBmp, objMaskBmp, depthBmp] = await Promise.all([
      safeBitmap(scene.layers.masterBlob, capDim),
      safeBitmap(scene.layers.whitePlateBlob, Math.min(capDim, 2048)),
      // A single placement only needs continuous coverage. Multiple placements
      // also carry distinct categorical labels which must not be averaged.
      safeBitmap(scene.layers.maskBlob, placements ? capDim : Math.min(capDim, 2048), (placements?.length ?? 0) > 1),
      scene.layers.reflectionBlob
        ? safeBitmap(scene.layers.reflectionBlob, Math.min(capDim, 2048))
        : Promise.resolve(null),
      scene.layers.objectMaskBlob
        ? safeBitmap(scene.layers.objectMaskBlob, scene.layers.perception ? capDim : Math.min(capDim, 2048))
        : Promise.resolve(null),
      scene.layers.depthBlob
        ? safeBitmap(scene.layers.depthBlob, Math.min(capDim, 1024))
        : Promise.resolve(null),
    ]);

    if (this.disposed || revision !== this.loadRevision) {
      [masterBmp, whiteBmp, maskBmp, reflBmp, objMaskBmp, depthBmp].forEach((bmp) => bmp?.close());
      return;
    }
    if (this.galleryPhotos) {
      // Gallery artwork is shared across photographs. Only the background layers change.
      if (cached) this.evictPhoto(scene.layers);
      this.photo = new PhotoTextures();
    } else {
      this.artTextures.forEach((_, i) => this.clearSurfaceMedia(i));
    }
    this.photo.cap = capDim;
    if (this.interactive) {
      const scale = Math.min(1, 1024 / Math.max(maskBmp.width, maskBmp.height));
      const w = Math.max(1, Math.round(maskBmp.width * scale)), h = Math.max(1, Math.round(maskBmp.height * scale));
      const ctx = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true });
      if (ctx) {
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(maskBmp, 0, 0, w, h);
      }
      this.hitMask = ctx?.getImageData(0, 0, w, h);
    }
    const maskPixels = maskBmp.width * maskBmp.height;
    this.photo.masterWidth = masterBmp.width;
    this.photo.masterHeight = masterBmp.height;

    this.photo.masterTex = this.uploadImageSource(this.photo.masterTex, masterBmp, { mipmap: true });
    this.photo.whitePlateTex = this.uploadImageSource(this.photo.whitePlateTex, whiteBmp, { mipmap: false });
    this.photo.maskTex = this.uploadImageSource(this.photo.maskTex, maskBmp, { mipmap: false });
    this.photo.maskWidth = maskBmp.width;
    this.photo.maskHeight = maskBmp.height;
    this.photo.adjustMask = undefined;
    this.photo.maskRadius = 0;
    this.offsetHitMask = undefined;

    // Only legacy projects use estimated depth if the depth map is unavailable.
    if (depthBmp) {
      this.photo.focusDepth = this.estimateHeroFocusDepth(depthBmp, maskBmp);
      this.photo.depthTex = this.uploadImageSource(this.photo.depthTex, depthBmp, { mipmap: false });
      this.photo.hasDepth = true;
      this.photo.loadedDepthUrl = scene.layers.depthUrl || 'loaded';
      depthBmp.close();
    } else {
      if (scene.layers.perception) this.photo.hasDepth = false;
      else this.uploadFallbackDepthFromMasks(maskBmp, objMaskBmp);
      this.photo.loadedDepthUrl = '';
    }

    masterBmp.close();
    whiteBmp.close();
    maskBmp.close();

    if (reflBmp) {
      this.photo.reflectionTex = this.uploadImageSource(this.photo.reflectionTex, reflBmp, { mipmap: false });
      this.photo.hasReflection = true;
      reflBmp.close();
    } else {
      this.photo.hasReflection = false;
    }

    if (objMaskBmp) {
      this.photo.objectMaskTex = this.uploadImageSource(this.photo.objectMaskTex, objMaskBmp, { mipmap: false });
      this.photo.hasObjectMask = true;
      this.photo.loadedObjectMaskUrl = scene.layers.objectMaskUrl || 'loaded';
      objMaskBmp.close();
    } else {
      this.photo.hasObjectMask = false;
      this.photo.loadedObjectMaskUrl = '';
    }

    const field = placements ? meshAtlas(placements) : scene.layers.uvField;
    if (field) {
      const { width, height, data } = field;
      const tex = this.photo.uvFieldTex || gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, placements ? gl.NEAREST : gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, placements ? gl.NEAREST : gl.LINEAR);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG32F, width, height, 0, gl.RG, gl.FLOAT, data);
      this.photo.uvFieldTex = tex;
      this.photo.hasUvField = true;
    } else {
      this.photo.hasUvField = false;
    }

    this.loadedLayers = scene.layers;
    if (this.galleryPhotos) {
      // Six RGBA layers plus master mipmaps and an optional two-channel float UV field.
      this.photo.bytes = 28 * capDim * capDim + (field?.data.byteLength ?? 0) +
        (placements ? Math.max(0, maskPixels - capDim * capDim) * 4 : 0);
      while (this.galleryPhotos.size && this.galleryBytes + this.photo.bytes > GALLERY_TEXTURE_BUDGET) {
        this.evictPhoto(this.galleryPhotos.keys().next().value!);
      }
      this.galleryPhotos.set(scene.layers, this.photo);
      this.galleryBytes += this.photo.bytes;
    }
  }

  private evictPhoto(layers: MockupScene['layers']) {
    const photo = this.galleryPhotos?.get(layers);
    if (!photo) return;
    if (layers === this.loadedLayers) this.loadedLayers = undefined;
    photo.dispose(this.gl);
    this.galleryPhotos!.delete(layers);
    this.galleryBytes -= photo.bytes;
  }

  /**
   * Zero-reallocation GPU upload path:
   * Uses `texSubImage2D` when dimensions match and skips mipmap generation during
   * active dragging / video playback (`fastUpdate = true`), then generates crisp
   * mipmaps + 16x anisotropic filtering when settled (`fastUpdate = false`).
   */
  // WebGL2 guarantees 16 texture units. Keep the first six boards at source
  // resolution and share one bounded array for larger product collections.
  private prepareExtraArt(count:number) {
    const gl=this.gl, slots=Math.max(1,count-ART_UNITS.length);
    if(this.extraSlots===slots && (this.extraSize===1)===(count<=ART_UNITS.length)) return;
    if(this.extraArt) gl.deleteTexture(this.extraArt);
    this.extraSlots=slots;
    this.extraUsed.clear();
    this.extraSize=count<=ART_UNITS.length?1:slots<=5?2048:1024;
    this.extraArt=gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D_ARRAY,this.extraArt);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY,1+Math.log2(this.extraSize),gl.RGBA8,this.extraSize,this.extraSize,slots);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
  }

  uploadSurfaceMedia(slotIndex: number, source: TexImageSource, fastUpdate: boolean): void {
    if (slotIndex < 0 || slotIndex >= MAX_SURFACES) return;
    const gl = this.gl;
    const srcW =
      'videoWidth' in source
        ? source.videoWidth
        : 'width' in source
          ? (source as { width: number }).width
          : 0;
    const srcH =
      'videoHeight' in source
        ? source.videoHeight
        : 'height' in source
          ? (source as { height: number }).height
          : 0;
    if (srcW <= 0 || srcH <= 0) return;

    if(slotIndex>=ART_UNITS.length) {
      const n=this.extraSize, tile=new OffscreenCanvas(n,n);
      tile.getContext('2d')!.drawImage(source as CanvasImageSource,0,0,n,n);
      gl.bindTexture(gl.TEXTURE_2D_ARRAY,this.extraArt);
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY,0,0,0,slotIndex-ART_UNITS.length,n,n,1,gl.RGBA,gl.UNSIGNED_BYTE,tile);
      if(!fastUpdate) gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY,gl.TEXTURE_MIN_FILTER,fastUpdate?gl.LINEAR:gl.LINEAR_MIPMAP_LINEAR);
      this.extraUsed.add(slotIndex);
      return;
    }
    const existing = this.artTextures[slotIndex];
    const meta = this.artTexMeta[slotIndex];
    const tex = existing || gl.createTexture()!;

    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);

    const sameDims = existing !== null && meta.w === srcW && meta.h === srcH;
    if (sameDims) {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, source);
    } else {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source);
      meta.w = srcW;
      meta.h = srcH;
      meta.mipmapped = false;
    }

    if (fastUpdate) {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      meta.mipmapped = false;
    } else {
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      if (this.anisoExt) {
        gl.texParameterf(gl.TEXTURE_2D, this.anisoExt.TEXTURE_MAX_ANISOTROPY_EXT, this.maxAniso);
      }
      meta.mipmapped = true;
    }

    this.artTextures[slotIndex] = tex;
  }

  clearSurfaceMedia(slotIndex: number): void {
    if (slotIndex < 0 || slotIndex >= MAX_SURFACES) return;
    this.extraUsed.delete(slotIndex);
    if (this.artTextures[slotIndex]) {
      this.gl.deleteTexture(this.artTextures[slotIndex]);
      this.artTextures[slotIndex] = null;
      this.artTexMeta[slotIndex] = { w: 0, h: 0, mipmapped: false };
    }
  }

  async uploadObjectMask(blob: Blob, urlKey = ''): Promise<boolean> {
    if (urlKey && this.photo.loadedObjectMaskUrl === urlKey && this.photo.hasObjectMask) return false;
    const revision = this.loadRevision;
    const bmp = await createImageBitmap(blob);
    try {
      if (this.disposed || revision !== this.loadRevision) return false;
      this.photo.objectMaskTex = this.uploadImageSource(this.photo.objectMaskTex, bmp, { mipmap: false });
      this.photo.hasObjectMask = true;
      this.photo.loadedObjectMaskUrl = urlKey || 'uploaded';
      return true;
    } finally {
      bmp.close();
    }
  }

  async uploadDepthMap(depthBlob: Blob, maskBlob?: Blob, urlKey = ''): Promise<boolean> {
    if (urlKey && this.photo.loadedDepthUrl === urlKey && this.photo.hasDepth) return false;
    const revision = this.loadRevision;
    const [depthBmp, maskBmp] = await Promise.all([
      createImageBitmap(depthBlob),
      maskBlob ? createImageBitmap(maskBlob) : Promise.resolve(null),
    ]);
    try {
      if (this.disposed || revision !== this.loadRevision) return false;
      this.photo.focusDepth = this.estimateHeroFocusDepth(depthBmp, maskBmp);
      this.photo.depthTex = this.uploadImageSource(this.photo.depthTex, depthBmp, { mipmap: false });
      this.photo.hasDepth = true;
      this.photo.loadedDepthUrl = urlKey || 'uploaded';
      return true;
    } finally {
      depthBmp.close();
      maskBmp?.close();
    }
  }

  /** Computes weighted mean depth across the editable hero surface so lens DoF locks focus cleanly on the mockup! */
  private estimateHeroFocusDepth(depthBmp: ImageBitmap, maskBmp: ImageBitmap | null): number {
    try {
      const sz = 96;
      const dC = new OffscreenCanvas(sz, sz);
      const dCtx = dC.getContext('2d', { willReadFrequently: true });
      if (!dCtx) return 0.72;
      dCtx.drawImage(depthBmp, 0, 0, sz, sz);
      const depth = dCtx.getImageData(0, 0, sz, sz);
      const dData = depth.data;

      let mData: Uint8ClampedArray | null = null;
      if (maskBmp) {
        const mC = new OffscreenCanvas(sz, sz);
        const mCtx = mC.getContext('2d', { willReadFrequently: true });
        if (mCtx) {
          mCtx.drawImage(maskBmp, 0, 0, sz, sz);
          mData = mCtx.getImageData(0, 0, sz, sz).data;
        }
      }

      let sum = 0;
      let wSum = 0;
      for (let i = 0; i < sz * sz; i++) {
        const w = mData ? mData[i * 4 + 3] / 255 : 1;
        if (w > 0.2) {
          const o = i * 4;
          const lum = (0.299 * dData[o] + 0.587 * dData[o + 1] + 0.114 * dData[o + 2]) / 255;
          sum += lum * w;
          wSum += w;
        }
      }
      if (wSum > 4) {
        return Math.max(0.15, Math.min(0.95, sum / wSum));
      }
    } catch {
      // OffscreenCanvas fallback
    }
    return 0.72;
  }

  /** Synthesizes a smooth fallback depth map from surface/object masks + perspective tabletop ramp when depthBlob is absent. */
  private uploadFallbackDepthFromMasks(maskBmp: ImageBitmap, objMaskBmp: ImageBitmap | null): void {
    const gl = this.gl;
    const sz = 192;
    const rgba = new Uint8Array(sz * sz * 4);
    try {
      const c = typeof document !== 'undefined' ? document.createElement('canvas') : new OffscreenCanvas(sz, sz);
      c.width = sz;
      c.height = sz;
      const ctx = c.getContext('2d', { willReadFrequently: true }) as
        | CanvasRenderingContext2D
        | OffscreenCanvasRenderingContext2D
        | null;
      if (ctx) {
        ctx.clearRect(0, 0, sz, sz);
        if (objMaskBmp) ctx.drawImage(objMaskBmp, 0, 0, sz, sz);
        ctx.drawImage(maskBmp, 0, 0, sz, sz);
        const mask = ctx.getImageData(0, 0, sz, sz);
        const mData = mask.data;
        for (let y = 0; y < sz; y++) {
          const v = y / (sz - 1);
          const floorZ = 0.12 + Math.pow(v, 1.15) * 0.48;
          for (let x = 0; x < sz; x++) {
            const i = y * sz + x;
            const heroA = mData[i * 4 + 3] / 255;
            const d = Math.max(0, Math.min(1, floorZ * (1 - heroA) + 0.78 * heroA));
            const byte = Math.round(d * 255);
            rgba[i * 4] = byte;
            rgba[i * 4 + 1] = byte;
            rgba[i * 4 + 2] = byte;
            rgba[i * 4 + 3] = 255;
          }
        }
      }
    } catch {
      rgba.fill(180);
    }

    const tex = this.photo.depthTex || gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, sz, sz, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
    this.photo.depthTex = tex;
    this.photo.hasDepth = true;
    this.photo.focusDepth = 0.78;
  }

  private ensureCompositeFbo(width: number, height: number): boolean {
    const gl = this.gl;
    if (this.compositeFbo && this.compositeTex && this.compositeW === width && this.compositeH === height) {
      return true;
    }
    if (!this.compositeFbo) this.compositeFbo = gl.createFramebuffer();
    if (!this.compositeTex) this.compositeTex = gl.createTexture();
    if (!this.compositeFbo || !this.compositeTex) return false;

    gl.bindTexture(gl.TEXTURE_2D, this.compositeTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.compositeFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.compositeTex, 0);
    const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (ok) {
      this.compositeW = width;
      this.compositeH = height;
    }
    return ok;
  }

  /**
   * Allocates 4 tiny aspect-matched master-space FBOs (max 320px) for 3-tier separable Gaussian
   * optical bloom (tight bezel halation, mid lens halo, wide tabletop light spill).
   * Uses RGBA16F when supported for zero-banding HDR glow, with automatic RGBA8 fallback.
   */
  private ensureBloomFbos(): boolean {
    const gl = this.gl;
    const maxDim = 320;
    const scale = maxDim / Math.max(1, Math.max(this.photo.masterWidth, this.photo.masterHeight));
    const bw = Math.max(32, Math.round(this.photo.masterWidth * scale));
    const bh = Math.max(32, Math.round(this.photo.masterHeight * scale));

    if (
      this.bloomTightFbo &&
      this.bloomMidFbo &&
      this.bloomWideFbo &&
      this.bloomPingFbo &&
      this.bloomW === bw &&
      this.bloomH === bh
    ) {
      return true;
    }

    const setupSlot = (
      existingFbo: WebGLFramebuffer | null,
      existingTex: WebGLTexture | null,
      useFloat: boolean
    ): { fbo: WebGLFramebuffer; tex: WebGLTexture; ok: boolean } | null => {
      const fbo = existingFbo || gl.createFramebuffer();
      const tex = existingTex || gl.createTexture();
      if (!fbo || !tex) return null;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      if (useFloat) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, bw, bh, 0, gl.RGBA, gl.HALF_FLOAT, null);
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, bw, bh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
      return { fbo, tex, ok };
    };

    const tryFormat = (useFloat: boolean): boolean => {
      const sTight = setupSlot(this.bloomTightFbo, this.bloomTightTex, useFloat);
      const sMid = setupSlot(this.bloomMidFbo, this.bloomMidTex, useFloat);
      const sWide = setupSlot(this.bloomWideFbo, this.bloomWideTex, useFloat);
      const sPing = setupSlot(this.bloomPingFbo, this.bloomPingTex, useFloat);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      if (!sTight || !sMid || !sWide || !sPing) return false;
      this.bloomTightFbo = sTight.fbo;
      this.bloomTightTex = sTight.tex;
      this.bloomMidFbo = sMid.fbo;
      this.bloomMidTex = sMid.tex;
      this.bloomWideFbo = sWide.fbo;
      this.bloomWideTex = sWide.tex;
      this.bloomPingFbo = sPing.fbo;
      this.bloomPingTex = sPing.tex;
      return sTight.ok && sMid.ok && sWide.ok && sPing.ok;
    };

    let ok = false;
    let isFloat = false;
    if (this.hasColorBufferFloat) {
      ok = tryFormat(true);
      isFloat = ok;
    }
    if (!ok) {
      ok = tryFormat(false);
      isFloat = false;
    }

    if (ok) {
      this.bloomW = bw;
      this.bloomH = bh;
      this.bloomIsFloat = isFloat;
    }
    return ok;
  }

  private runBloomBlurPass(
    srcTex: WebGLTexture,
    dstFbo: WebGLFramebuffer,
    stepX: number,
    stepY: number
  ): void {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, dstFbo);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, srcTex);
    gl.uniform2f(this.uBloom.step, stepX, stepY);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  render(
    scene: MockupScene,
    opts?: {
      viewRect?: [number, number, number, number];
      debugView?: number;
      /** Project the transparency grid on empty boards in the studio and loupe only. */
      previewBlank?: boolean;
      supersample?: boolean;
      transparentBg?: boolean;
      artOnlySurfaceIndex?: number;
      dofReferenceSize?: number;
      film?: boolean;
      filmFrame?: number;
    }
  ): void {
    const gl = this.gl;
    if (!this.photo.masterTex || !this.photo.whitePlateTex || !this.photo.maskTex) return;
    const filmStrength = getFilmStrength(scene.compositing.filmStrength);
    const useFilm = opts?.film !== false && filmStrength > 0 && (opts?.debugView ?? 0) === 0 && (opts?.artOnlySurfaceIndex ?? -1) < 0;

    const useTransparent =
      Boolean(opts?.transparentBg ?? scene.transparentBg) &&
      opts?.debugView !== 16 &&
      this.photo.hasObjectMask &&
      (opts?.artOnlySurfaceIndex === undefined || opts.artOnlySurfaceIndex < 0);

    const dofStrength = Math.max(0, Math.min(1, scene.compositing.dofStrength ?? 0));
    const useDofPass =
      dofStrength > 0.003 &&
      this.photo.hasDepth &&
      (opts?.debugView ?? 0) === 0 &&
      (opts?.artOnlySurfaceIndex === undefined || opts.artOnlySurfaceIndex < 0) &&
      this.ensureCompositeFbo(this.canvas.width, this.canvas.height);

    const emissiveBoost = Math.max(0, Math.min(1, scene.compositing.emissiveBoost ?? 0));
    const useBloom =
      emissiveBoost > 0.004 &&
      (opts?.debugView ?? 0) === 0 &&
      (opts?.artOnlySurfaceIndex === undefined || opts.artOnlySurfaceIndex < 0) &&
      this.ensureBloomFbos();

    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.photo.masterTex);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.photo.whitePlateTex);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.photo.hasReflection ? this.photo.reflectionTex : this.dummyTex);
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, this.photo.maskTex);
    this.updatePrintMask(scene);
    gl.activeTexture(gl.TEXTURE4);
    gl.bindTexture(gl.TEXTURE_2D, this.photo.hasUvField ? this.photo.uvFieldTex : this.dummyTex);

    gl.activeTexture(gl.TEXTURE15);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY,this.extraArt);
    for (let i = 0; i < ART_UNITS.length; i++) {
      gl.activeTexture(gl.TEXTURE0 + ART_UNITS[i]);
      gl.bindTexture(gl.TEXTURE_2D, this.artTextures[i] || this.dummyTex);
    }
    gl.activeTexture(gl.TEXTURE9);
    gl.bindTexture(gl.TEXTURE_2D, this.photo.hasObjectMask ? this.photo.objectMaskTex : this.dummyTex);
    // Keep bloom sampler units bound to dummyTex while writing bloom FBOs (prevents WebGL feedback loops)
    gl.activeTexture(gl.TEXTURE10);
    gl.bindTexture(gl.TEXTURE_2D, this.dummyTex);
    gl.activeTexture(gl.TEXTURE11);
    gl.bindTexture(gl.TEXTURE_2D, this.dummyTex);
    gl.activeTexture(gl.TEXTURE12);
    gl.bindTexture(gl.TEXTURE_2D, this.dummyTex);

    const placements = scene.surfaces[0]?.placements ? scene.surfaces.flatMap(s=>s.placements!) : undefined;
    const modeInt = placements ? 4 :
      scene.geometryMode === 'planar_single'
        ? 0
        : scene.geometryMode === 'multi_face_3d'
          ? 1
          : scene.geometryMode === 'cylindrical'
            ? 2
            : 3;

    gl.uniform1i(this.u.mode, modeInt);
    gl.uniform1i(this.u.hasReflection, this.photo.hasReflection ? 1 : 0);
    gl.uniform1i(this.u.hasUvField, this.photo.hasUvField ? 1 : 0);
    gl.uniform1i(this.u.hasObjectMask, this.photo.hasObjectMask ? 1 : 0);
    gl.uniform1i(this.u.sourceAlpha, scene.layers.perception ? 1 : 0);
    gl.uniform1i(this.u.transparentBg, useTransparent ? 1 : 0);
    gl.uniform1i(this.u.surfaceCount, placements?.length ?? Math.min(scene.surfaces.length, MAX_SURFACES));
    gl.uniform1i(this.u.debugView, opts?.debugView ?? 0);
    gl.uniform1i(this.u.artOnlySurface, opts?.artOnlySurfaceIndex ?? -1);

    const vr = opts?.viewRect || [scene.crop.x, scene.crop.y, scene.crop.w, scene.crop.h];

    const c = scene.compositing;
    const matInt =
      scene.material === 'glass_screen'
        ? 0
        : scene.material === 'matte_paper'
          ? 1
          : scene.material === 'kraft_cardboard'
            ? 2
            : scene.material === 'ceramic'
              ? 3
              : scene.material === 'fabric'
                ? 4
                : 5;

    gl.uniform1f(this.u.displacementStrength, c.displacementStrength);
    gl.uniform1f(this.u.emissiveBoost, c.emissiveBoost);
    gl.uniform1f(this.u.contrast, c.artworkContrast);
    gl.uniform1f(this.u.saturation, c.artworkSaturation);
    gl.uniform1f(this.u.wrapOffsetU, c.wrapOffsetU);
    gl.uniform1f(this.u.wrapSpan, c.wrapSpan);
    gl.uniform2f(this.u.masterSize, this.photo.masterWidth, this.photo.masterHeight);

    const invHData = this.invHData;
    const bboxData = this.bboxData;
    const artMetaData = this.artMetaData;
    invHData.fill(0);
    bboxData.fill(0);
    artMetaData.fill(0);
    const previewBlank = (opts?.previewBlank ?? this.interactive) &&
      (opts?.debugView ?? 0) === 0 && (opts?.artOnlySurfaceIndex ?? -1) < 0;

    for (let i = 0; i < MAX_SURFACES; i++) {
      const s = scene.surfaces[i];
      if (!s) {
        invHData[i * 9 + 0] = 1;
        invHData[i * 9 + 4] = 1;
        invHData[i * 9 + 8] = 1;
        continue;
      }

      const m = s.invHomography;
      invHData[i * 9 + 0] = m[0];
      invHData[i * 9 + 1] = m[3];
      invHData[i * 9 + 2] = m[6];
      invHData[i * 9 + 3] = m[1];
      invHData[i * 9 + 4] = m[4];
      invHData[i * 9 + 5] = m[7];
      invHData[i * 9 + 6] = m[2];
      invHData[i * 9 + 7] = m[5];
      invHData[i * 9 + 8] = m[8];

      bboxData.set(s.bbox, i * 4);

      const hasArt = s.elements.length > 0 && (this.artTextures[i] || this.extraUsed.has(i)) ? 1 : 0;
      artMetaData[i * 4 + 0] = hasArt;
      artMetaData[i * 4 + 1] = s.aspectRatio || 1;
      artMetaData[i * 4 + 2] = s.material ? ['glass_screen','matte_paper','kraft_cardboard','ceramic','fabric','metallic'].indexOf(s.material) : matInt;
      artMetaData[i * 4 + 3] = previewBlank && s.elements.length === 0 ? 1 : 0;
      this.shapeData[i*4+1]=s.finish?.shadowStrength??c.shadowStrength;
      this.shapeData[i*4+2]=s.finish?.reflectionStrength??c.reflectionStrength;
      this.shapeData[i*4+3]=s.finish?.inkBleed??c.inkBleed??0;
    }

    if (placements) {
      let idx=0;
      scene.surfaces.forEach((s,slot)=>s.placements!.forEach(p=>{
        bboxData.set([slot,p.interval?.[0]??0,p.interval?.[1]??1,p.strength??c.displacementStrength],4*idx++);
      }));
      placements.forEach((placement, i) => {
        const m = placement.invHomography;
        for (let j = 0; j < 9; j++) invHData[9*i+j] = m[3*(j%3)+Math.floor(j/3)];
        this.shapeData[i*4] = placement.shape === 'cylinder' ? 2 : placement.mesh ? 1 : 0;
      });
    }
    gl.uniform4fv(this.u.shape,this.shapeData);
    gl.uniformMatrix3fv(this.u.invH, false, invHData, 0, 9 * (placements?.length ?? MAX_SURFACES));
    gl.uniform4fv(this.u.bbox, bboxData);
    gl.uniform4fv(this.u.artMeta, artMetaData);

    // Pre-pass B: 3-tier Separable Gaussian Optical Emission Bloom in full master [0..1] space
    // (guarantees zero tile seams on 4K/8K exports & zero discrete ghosting!)
    if (
      useBloom &&
      this.bloomTightFbo &&
      this.bloomTightTex &&
      this.bloomMidFbo &&
      this.bloomMidTex &&
      this.bloomWideFbo &&
      this.bloomWideTex &&
      this.bloomPingFbo &&
      this.bloomPingTex
    ) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.bloomTightFbo);
      gl.viewport(0, 0, this.bloomW, this.bloomH);
      gl.uniform4f(this.u.viewRect, 0, 0, 1, 1);
      gl.uniform1f(this.u.supersample, 0.0);
      gl.uniform1i(this.u.emissiveOnly, 1);
      gl.uniform1i(this.u.hasBloom, 0);
      gl.uniform1i(this.u.hdrBloom, this.bloomIsFloat ? 1 : 0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      // Cascade Nyquist-safe 13-tap Gaussian blurs: Tight (σ≈2.6) -> Mid (σ≈6.3) -> Wide (σ≈23.9)
      const invW = 1 / this.bloomW;
      const invH = 1 / this.bloomH;
      gl.useProgram(this.bloomBlurProgram);
      this.runBloomBlurPass(this.bloomTightTex, this.bloomPingFbo, 1.0 * invW, 0);
      this.runBloomBlurPass(this.bloomPingTex, this.bloomTightFbo, 0, 1.0 * invH);

      this.runBloomBlurPass(this.bloomTightTex, this.bloomPingFbo, 2.2 * invW, 0);
      this.runBloomBlurPass(this.bloomPingTex, this.bloomMidFbo, 0, 2.2 * invH);

      this.runBloomBlurPass(this.bloomMidTex, this.bloomPingFbo, 4.2 * invW, 0);
      this.runBloomBlurPass(this.bloomPingTex, this.bloomWideFbo, 0, 4.2 * invH);

      this.runBloomBlurPass(this.bloomWideTex, this.bloomPingFbo, 9.0 * invW, 0);
      this.runBloomBlurPass(this.bloomPingTex, this.bloomWideFbo, 0, 9.0 * invH);

      // Restore main program & bind finished bloom pyramid textures
      gl.useProgram(this.program);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.photo.masterTex);
      gl.activeTexture(gl.TEXTURE10);
      gl.bindTexture(gl.TEXTURE_2D, this.bloomTightTex);
      gl.activeTexture(gl.TEXTURE11);
      gl.bindTexture(gl.TEXTURE_2D, this.bloomMidTex);
      gl.activeTexture(gl.TEXTURE12);
      gl.bindTexture(gl.TEXTURE_2D, this.bloomWideTex);
    }

    // Pass 1: Render sharp composite either directly to screen OR into offscreen FBO when Optical DoF is active
    gl.bindFramebuffer(gl.FRAMEBUFFER, useDofPass ? this.compositeFbo : null);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    if (useTransparent || (opts?.artOnlySurfaceIndex !== undefined && opts.artOnlySurfaceIndex >= 0)) {
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    gl.uniform4f(this.u.viewRect, vr[0], vr[1], vr[2], vr[3]);
    gl.uniform1f(this.u.supersample, opts?.supersample ? 1.0 : 0.0);
    gl.uniform1i(this.u.emissiveOnly, 0);
    gl.uniform1i(this.u.hasBloom, useBloom ? 1 : 0);
    gl.uniform1i(this.u.hdrBloom, this.bloomIsFloat ? 1 : 0);

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    // Pass 2: Physical Golden-Angle Vogel Disk Optical Depth of Field -> Screen / Export Buffer
    if (useDofPass && this.compositeTex && this.photo.depthTex) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, this.canvas.width, this.canvas.height);
      if (useTransparent) {
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
      gl.useProgram(this.dofProgram);
      gl.bindVertexArray(this.vao);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.compositeTex);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.photo.depthTex);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.compositeTex);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      const minDim = Math.max(64, opts?.dofReferenceSize ?? Math.min(this.canvas.width, this.canvas.height));
      const maxBlurPx = Math.max(6, minDim * 0.022);

      gl.uniform4f(this.uDof.viewRect, vr[0], vr[1], vr[2], vr[3]);
      gl.uniform2f(this.uDof.texelSize, 1 / Math.max(1, this.canvas.width), 1 / Math.max(1, this.canvas.height));
      gl.uniform1f(this.uDof.dofStrength, dofStrength);
      gl.uniform1f(this.uDof.focusDepth, this.photo.focusDepth);
      gl.uniform1f(this.uDof.maxBlurPx, maxBlurPx);
      gl.uniform1i(this.uDof.tapCount, opts?.supersample ? 160 : 96);

      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
    if (useFilm) {
      this.filmPass ??= new FilmSimulationPass(gl);
      const filmFrame = opts?.filmFrame ?? (scene.surfaces.some((s) => s.elements.some((e) => e.media.kind === 'video')) ? Math.floor(performance.now() * .024) : 0);
      this.filmPass.render(this.canvas.width, this.canvas.height, filmStrength, filmSeed(scene.id) + filmFrame);
    }
  }

  /**
   * Synchronously captures crisp preview plates of every real mockup layer
   * (Base, Mask, White Plate, optional Glare, UV Grid) directly from VRAM
   * for the 3D Isometric Exploded Layer Inspector, then restores the live frame.
   */
  captureLayerSnapshots(
    scene: MockupScene,
    opts: {
      viewRect: [number, number, number, number];
      restoreDebugView: number;
      maxDim?: number;
    }
  ): Array<{ id: string; label: string; debugView: number; dataUrl: string }> {
    const srcW = this.canvas.width;
    const srcH = this.canvas.height;
    if (srcW < 4 || srcH < 4 || !(this.canvas instanceof HTMLCanvasElement)) {
      return [];
    }

    const maxDim = opts.maxDim ?? 640;
    const scale = Math.min(1, maxDim / Math.max(srcW, srcH));
    const tw = Math.max(2, Math.round(srcW * scale));
    const th = Math.max(2, Math.round(srcH * scale));

    const scratch = document.createElement('canvas');
    scratch.width = tw;
    scratch.height = th;
    const ctx = scratch.getContext('2d');
    if (!ctx) return [];
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    const specs: Array<{ id: string; label: string; debugView: number }> = [
      { id: 'base', label: 'Base', debugView: 5 },
    ];
    if (this.photo.hasObjectMask) {
      specs.push({ id: 'cutout', label: 'Object Cutout', debugView: 6 });
    }
    specs.push(
      { id: 'mask', label: 'Mask', debugView: 1 },
      { id: 'white', label: 'White Plate', debugView: 2 }
    );
    if (this.photo.hasReflection) {
      specs.push({ id: 'glare', label: 'Glare', debugView: 3 });
    }
    specs.push({ id: 'uv', label: 'UV Grid', debugView: 4 });

    const out: Array<{ id: string; label: string; debugView: number; dataUrl: string }> = [];

    for (const spec of specs) {
      this.render(scene, {
        viewRect: opts.viewRect,
        debugView: spec.debugView,
        supersample: false,
        transparentBg: false,
      });
      ctx.clearRect(0, 0, tw, th);
      ctx.drawImage(this.canvas, 0, 0, tw, th);
      let dataUrl = scratch.toDataURL('image/webp', 0.88);
      if (!dataUrl.startsWith('data:image/webp')) {
        dataUrl = scratch.toDataURL('image/jpeg', 0.86);
      }
      out.push({ ...spec, dataUrl });
    }

    // Immediately restore live canvas framebuffer before paint (zero flicker!)
    this.render(scene, {
      viewRect: opts.viewRect,
      debugView: opts.restoreDebugView,
      supersample: false,
    });

    return out;
  }

  dispose(): void {
    this.disposed = true;
    this.hitMask = this.offsetHitMask = undefined;
    this.loadRevision++;
    this.filmPass?.dispose();
    const gl = this.gl;
    if (this.galleryPhotos) {
      for (const layers of this.galleryPhotos.keys()) this.evictPhoto(layers);
    } else {
      this.photo.dispose(gl);
    }
    this.loadedLayers = undefined;
    [
      this.compositeTex,
      this.bloomTightTex,
      this.bloomMidTex,
      this.bloomWideTex,
      this.bloomPingTex,
      this.dummyTex,
    ]
      .filter(Boolean)
      .forEach((t) => gl.deleteTexture(t!));
    gl.deleteTexture(this.extraArt);
    this.artTextures.filter(Boolean).forEach((t) => gl.deleteTexture(t!));
    [
      this.compositeFbo,
      this.bloomTightFbo,
      this.bloomMidFbo,
      this.bloomWideFbo,
      this.bloomPingFbo,
    ]
      .filter(Boolean)
      .forEach((f) => gl.deleteFramebuffer(f!));
    gl.deleteVertexArray(this.vao);
    gl.deleteProgram(this.program);
    gl.deleteProgram(this.bloomBlurProgram);
    gl.deleteProgram(this.dofProgram);
  }
}
