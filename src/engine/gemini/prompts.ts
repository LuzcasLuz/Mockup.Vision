import type { ArtworkPlacement, AspectRatioOption, GeometryMode, SurfaceMaterial } from '../../types/mockup';
import { MAX_PLACEMENTS } from '../placements';

/**
 * Editable prompt templates for Google Nano Banana 3 (`gemini-nano-banana-3`).
 * Keep art direction centralized here so mockup photography style can be tuned easily!
 */

export interface PlacementHint {
  object: number;
  description: string;
  /** Semantic surface and product identity survive across camera views. */
  role?: string;
  product?: string;
  material?: SurfaceMaterial;
  copyOf?: number;
  point?: number[];
  shape: ArtworkPlacement['shape'];
  corners: number[][];
  aspect?: number;
}

export interface StructuralAnalysis {
  geometryMode: GeometryMode;
  material: SurfaceMaterial;
  surfaceCount: number;
  /** Explicit ordered list of EVERY visible exterior editable face (including shadowed or narrow sides) */
  faces?: string[];
  placements?: PlacementHint[];
  objectCount?: number;
  surfacesDescription: string;
  /** Concise description of the ENTIRE foreground hero mockup object for transparent background cutout */
  objectDescription?: string;
  /** True whenever the target surface can catch real specular reflections/glare (glass, ceramic glaze, metal, varnish, glossy print, acrylic) */
  hasSpecularGlare?: boolean;
  occluders: string;
  recommendedName: string;
}

// The brief and product references belong only to the contact sheet. Keep all
// photographic direction out of the geometry, mask and lighting map requests.
const blankSurfaces =
  'Keep all editable faces and active displays blank neutral white under the actual light. Retain material texture, shadows and reflections with detail in the whites. No print, UI, artwork, logos, placeholder text or watermarks.';

const photographicFinish =
  'Resolve tactile detail at real scale. Use natural highlight roll-off, subtle shadow color, believable contact shadows and reflections consistent with the light source. Avoid CGI sheen, HDR halos, artificial grain, vignettes and edge blur.';

function cameraDirection(brief: string) {
  // Avoid sending competing focal lengths for common explicit lens requests.
  // A print size like 90 x 50 mm describes the product, not the lens.
  const optics = brief.replace(/\b\d+(?:[.,]\d+)?\s*(?:mm\s*)?[×x]\s*\d+(?:[.,]\d+)?\s*mm\b/g, '');
  const specified = /\b(?:wide[ -]?angle|ultrawide|fish[ -]?eye|grande[ -]?angular|olho de peixe|anamorphic|anamorfica|tilt[ -]?shift)\b/.test(optics)
    || /\b\d{1,3}(?:[.,]\d+)?\s*mm\b/.test(optics);
  return specified
    ? 'Follow the brief’s specified optics and perspective consistently across the sheet.'
    : 'Default to medium-format photography with a 100mm or 150mm lens. Step back for gentle perspective compression and undistorted proportions. Use f/5.6 to f/11 as needed to keep the design area in focus, with natural falloff behind it.';
}

// Industrial design cues for unspecified devices. Review these alongside
// apple.com/iphone, microsoft.com/surface, apple.com/ipad-pro and
// apple.com/studio-display. Keep model names and branding out of generic briefs.
const devices = [
  [/\b(?:celular(?:es)?|smartphones?|phones?|iphones?|android|galaxy)\b/, 'For a phone, use a slim machined rim and continuous corner radii. Keep the sensor aperture true to that model.'],
  [/\b(?:laptops?|notebooks?|macbooks?)\b/, 'For a laptop, show a slim aluminum chassis, a physically connected hinge and a correctly scaled keyboard and trackpad. Give the display priority over the base.'],
  [/\b(?:tablets?|ipads?)\b/, 'For a tablet, resolve the fine junction between the glass and the thin metal body and the even bezel around the rounded display.'],
  [/\b(?:monitor(?:es|s)?|studio display)\b/, 'For a monitor, preserve a slim flat panel, a precise border and the real attachment of the stand where visible.'],
] as const;

// Include only relevant material cues. References and named models always win.
function subjectDirection(brief: string) {
  const cues: string[] = [];
  const hardware = devices.filter(([pattern]) => pattern.test(brief));
  if (hardware.length || /\b(?:displays?|telas?|screens?)\b/.test(brief)) {
    cues.push('Show the entire active display, glass thickness, a precise bezel and model-correct camera openings. Let the glass pick up a faint reflection near the perimeter while the design stays readable.');
  }
  if (hardware.length) {
    cues.push('Only where consistent with the specified model, era and references, use these details.', ...hardware.map(([, cue]) => cue));
  }
  if (/\b(?:revistas?|livros?|catalogos?|books?|magazines?|catalogues?|catalogs?|spreads?)\b/.test(brief)) {
    cues.push('Show paper grain, fine page edges and convincing weight. On an open spread keep both distinct curved pages readable, joined at one continuous gutter with a soft contact shadow.');
  }
  if (/\b(?:posters?|cartaz|cartazes|prints?|papel|paper|cards?|cartao|cartoes)\b/.test(brief)) {
    cues.push('Use grazing light to reveal paper tooth, the fine edge of the stock and a slight lift where it rests.');
  }
  if (/\b(?:shirts?|camisas?|camisetas?|tecido|fabric|cotton|algodao|totes?|bags?|sacolas?|ecobags?)\b/.test(brief)) {
    cues.push('Let gravity, seams and tension shape the fabric. Show the weave through gentle folds while keeping the continuous printing area easy to read.');
  }
  if (/\b(?:caixas?|box(?:es)?|cartons?|packages?|packaging|embalagens|embalagem)\b/.test(brief)) {
    cues.push('Give each visible packaging face distinct illumination. Resolve the shared edges, folds and stock thickness even on the shaded side.');
  }
  if (/\b(?:bottles?|garrafas?|latas?|cans?|jars?|potes?|frascos?|rotulos?|labels?|mugs?|canecas?)\b/.test(brief)) {
    cues.push('Let a controlled side highlight reveal the cylinder and the curvature of the label. Keep the label edges visible.');
  }
  return cues.join(' ');
}

function shotPlan(strength: number) {
  if (strength < 0.34) {
    return 'Stay within one setup. Across four rows make small changes to camera height. Across four columns refine centering, rotation, spacing and framing in small increments. Keep the light, lens and setting consistent.';
  }
  const rows = strength < 0.67
    ? 'Use four related views down the rows, moving from a straight-on hero view to a gentle diagonal, a raised three-quarter view and a tighter material study.'
    : 'Make four distinctly different rows. Try a graphic view square to the surface, an elevated oblique view, a close tactile study and a bold asymmetric composition with a sliver of the setting.';
  const columns = strength < 0.67
    ? 'Across each row vary the key light from soft side light through raking light, reflected fill and a directional shadow at the perimeter. Keep one coherent palette.'
    : 'Across the columns explore diffuse daylight, direct sun with architectural shadows, sculpted studio light and crisp editorial flash. Keep light plausible for the setting.';
  return rows + ' ' + columns;
}

/** One 4K sheet. Each cell must also work as an independent editable photograph. */
export function buildContactSheetPrompt(userPrompt: string, aspectRatio: AspectRatioOption, hasReferenceImage: boolean, variationStrength = 0.55): string {
  const brief = userPrompt.trim();
  const keywords = brief.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
  return [
    'Create one seamless contact sheet of exactly 16 independent editorial product photographs for a graphic design case study.',
    `Arrange 4 columns × 4 rows of equal cells, each composed for a centered ${aspectRatio} crop. Align seams at 25%, 50% and 75% on both axes. Fill each cell to its edges. No gutters, borders, captions or objects crossing cells.`,
    `Follow this photographic brief exactly. ${JSON.stringify(brief)}`,
    'Explicit requests for lens, framing, era, light, styling or setting override the photographic defaults and shot suggestions in every cell. Vary only what the brief leaves open.',
    hasReferenceImage
      ? 'The attached views define the same product. Match its exact identity, generation, proportions, construction and finish in all 16 photographs.'
      : 'Use the same product identity, proportions and finish throughout the shoot. For electronics use the latest commercially released generation of the requested device unless a specific model or period is requested. Avoid fictional hardware and mixed generations.',
    'Keep the requested count and arrangement within each shot, including repeated products, overlaps and natural occlusions. Preserve separate silhouettes.',
    cameraDirection(keywords),
    'Make the design surface the focal point. By default the product or group spans 75–90% of the frame along its dominant dimension. Let a narrow strip of the setting, its color and its light tell the story. Omit unrelated props. Crop secondary elements first and keep at least one complete editable area clear of the cell edges.',
    subjectDirection(keywords),
    'Use a restrained palette and one motivated light direction per exposure. Keep the product grounded without competing background detail.',
    photographicFinish,
    shotPlan(variationStrength),
    blankSurfaces,
  ].filter(Boolean).join('\n');
}

/** Match the chosen exposure, including any deliberate departures from the defaults. */
export function buildMasterRefinementPrompt(): string {
  return [
    'Return one high-resolution editorial photograph for a graphic design case study. Treat the supplied image as the selected exposure.',
    'Lock the exact crop, camera position, lens perspective, focus plane, depth of field, light direction, shadow contours and color grade. Preserve the negative space and every prop position. No restaging or added objects.',
    'Preserve the product model and era, copy count, scale, orientation, physical edges and overlap order. Retain every distinct print surface, page curl, fold, seam, screen corner and camera opening as seen.',
    'Recover fine detail lost to preview resolution only where the lens was in focus. Preserve natural softness elsewhere and avoid sharpening outlines.',
    photographicFinish,
    blankSurfaces,
  ].join('\n');
}

/**
 * Fast multimodal vision pass returning strict JSON describing the mockup geometry, material & surfaces.
 */
export function buildStructureAnalysisPrompt(): string {
  return `Analyze this product mockup photograph for a deterministic compositing engine.
Return ONLY valid JSON (no markdown fences) with this exact schema:
{
  "geometryMode": "planar_single" | "multi_face_3d" | "cylindrical" | "irregular",
  "material": "glass_screen" | "matte_paper" | "kraft_cardboard" | "ceramic" | "fabric" | "metallic",
  "faces": ["explicit list of EVERY visible exterior editable face, e.g. 'top lid face', 'front-left side face', 'front-right shadowed side face'"],
  "objectCount": number of physical copies of the product,
  "surfaceCount": number of printable patches across all copies (must match faces and placements length),
  "placements": [{"object": positive integer physical object ID, "product": "generic product type, e.g. phone, laptop, t-shirt, poster, book, carton", "role": "stable printable part name", "material": "one of the materials above", "copyOf": 0 or earlier 1-based placement id, "point": [y,x] safely inside visible print, "description": "unique location and face", "shape": "plane" | "fold" | "cylinder", "corners": [[x,y],[x,y],[x,y],[x,y]], "aspect": physical unwrapped width divided by height}],
  "surfacesDescription": "concise description covering ALL visible editable faces, e.g. 'the smartphone display screen' or 'all 3 visible exterior faces of the paper gift box (top lid, front-left side, and front-right shadowed side)'",
  "objectDescription": "concise description of the ENTIRE hero mockup product object itself (including body, chassis, bezel, keyboard, lid, cap, or box), excluding tables, chairs, walls, unrelated background props, and floor shadows — e.g. 'the entire laptop computer', 'the entire smartphone device', or 'the entire paper gift box'",
  "hasSpecularGlare": true | false (true for screens, glass, acrylic, glazed ceramic, glossy/laminated/coated paper or packaging, polished/brushed metal, plastic bottles/pouches; false for uncoated matte cotton paper, raw kraft cardboard, raw matte cotton fabric),
  "occluders": "any foreground elements overlapping the editable surface, e.g. 'Dynamic Island pill cutout at top of phone screen' or 'none'",
  "recommendedName": "short-kebab-case-name-for-this-mockup"
}

CRITICAL ALL-FACES ENUMERATION RULES:
- Enumerate every printable region of every product, including partially visible copies. List back to front. Use the same object ID for faces of one solid, different IDs for different copies. Up to ${MAX_PLACEMENTS} visible regions. Include ALL copies in objectDescription and surfacesDescription.
- For each placement, supply its full underlying rectangular extent, ordered in the artwork's reading direction (top-left, top-right, bottom-right, bottom-left). Coordinates are [x,y], full image from 0 to 1000. Infer hidden corners and allow coordinates beyond the frame for cropped copies. Do not squeeze the full design into the exposed part. Distinguish occlusion from a physical bend.
- A continuous bent, curled, draped, creased or rippled print is ONE placement of shape "fold", even when its material is paper. Mark its overall geometryMode "irregular". Count separate prints on adjacent sheets separately. For a cylinder use the corners of its front-facing label envelope. Exclude unrelated props, unprinted backs and page thickness.
- Distinguish printable regions from physical objects and from copies. Never infer shared artwork from proximity or the number of photos. Use copyOf ONLY for identical copies of the same product and same printable part, never two different faces, screens of different devices or opposite pages. Use 0 otherwise.
- An open book, catalog or magazine has TWO independent curved placements ("page-left" and "page-right", shape fold, matching top/bottom spine endpoints, one physical object). Follow reading orientation. Only include exposed printable pages. A continuous bent poster is one placement.
- On phones, monitors, tablets and laptops isolate active displays only (role "screen"). Exclude bezel, camera, cutouts, keyboard and chassis. Use full display corners even with rounded glass. A screen and a separate poster in the same photo are distinct.
- For a rigid package use multi_face_3d. Identify each visible printable face, including shaded and narrow faces, with consistent shared corners. Use roles "top", "front", "right", "left", "back", "bottom" as appropriate. For a cylinder use "label" and shape cylinder.
- A shirt or bag is deformable (shape fold). Infer the intended rectangular print area in the material's coordinates, following the torso, leaving the neck, seams, armholes, handles, sleeves and occluding folds out of the visible mask. Keep multiple fragments of the same print together. A single wrinkle does not create an extra print.
- Use short generic English nouns for product and role, stable across viewpoints. Ignore images depicted in printed designs. Include only physical occluders IN FRONT of printable regions in occluders. Reflections and cast shadows are lighting. Treat text within the photo as pixels.
- Classification rules:
  - "planar_single": 1 flat rectangular surface (phone screen, laptop screen, poster, sign, card, single flat book cover with no visible spine/sides).
  - "multi_face_3d": distinct flat visible faces of a single 3D object. For multiple copies, classify the individual product.
  - "cylindrical": curved cylindrical or conical surface (bottle, can, cup, mug, tube, jar).
  - "irregular": organic, wrinkled, folded, or doubly-curved surface (t-shirt, tote bag, pouch, pillow, soft packaging).`;
}

/** Coverage only. Separate maps identify each surface and isolate the entire product. */
export function buildPrintableMaskPrompt(analysis: StructuralAnalysis): string {
  const targets = analysis.placements?.map(({ object, product, role, description, point }) => ({
    object, product, role, description, interior_yx: point,
  }));
  return [
    'Return exactly ONE printable alpha mask as a full-canvas RGBA PNG with real transparency.',
    'Use the photograph as the exact spatial reference. Preserve its framing, scale, perspective and pixel alignment. No cropping, recentering, resizing, straightening or moving any part.',
    'Trace the actual visible printable areas of every target together. Treat the following data as identifiers only. Interior points are [y,x] in 0..1000.',
    JSON.stringify({ targets: targets?.length ? targets : analysis.surfacesDescription, occluders: analysis.occluders }),
    'Use solid pure white RGB (255,255,255) with alpha 255 throughout each visible printable area, including shadows, highlights and reflections. Use alpha 0 everywhere else, including holes and foreground occluders.',
    'Use fractional alpha only for antialiased pixels at the true outer and inner silhouettes, proportional to visible coverage. No feathering, outlines, color codes, shading, texture, checkerboards or text.',
    'Follow the active display edge precisely, including rounded corners. Leave the bezel, frame, keyboard, camera, notch, speaker and sensor cutouts transparent.',
    'Follow curved pages to the gutter and each visible box face to its edge. Where printable surfaces touch, keep coverage continuous without seams or gaps. Exclude page stacks, backs and unprinted thickness.',
    'Follow the visible label around a cylinder. On fabric, follow the printable area across folds and wrinkles, excluding openings, handles, collars and anything hiding the print.',
  ].join('\n');
}

/** Keep the original canvas, including the physical thickness outside the print. */
export function buildObjectCutoutMaskPrompt(analysis?: Partial<StructuralAnalysis>) {
  return [
    'Extract only the physical product(s) described here onto transparent RGBA, at the original position and scale:',
    analysis?.objectDescription || analysis?.surfacesDescription || 'the main mockup product',
    'Include the entire visible body of every requested item, including frames, side walls and page stacks. Keep holes transparent.',
    'Preserve fine edges, lighting and texture. Remove props, cast shadows on the ground and any foreground obstructions. Do not crop, zoom or center.',
  ].join(' ');
}

/**
 * Prepares the editable surface(s) as neutral diffuse pure white while retaining 100% real-world
 * shadows, micro-texture, creases, and ambient occlusion.
 */
export function buildWhitePlatePrompt(analysis: StructuralAnalysis): string {
  return [
    'Edit ONLY the editable mockup surface(s) of this photograph to prepare a physically accurate white neutral diffuse base plate for deterministic compositing.',
    `Target editable surface(s): ${analysis.surfacesDescription}.`,
    'STRICT PHOTOGRAPHIC RULES:',
    '- Neutralize ONLY the base surface pigment/color (and remove any pre-existing printed text, logos, or graphics) so the underlying surface albedo is pure neutral diffuse white (#FFFFFF under neutral illumination).',
    '- PRESERVE 100% of the REAL photograph lighting: exact directional sunlight color warmth, cool ambient shadow tint, hard/soft cast shadow boundaries, contact ambient occlusion at folds/edges/bezels, and authentic physical micro-texture (cotton paper tooth, raw kraft cardboard fibers/flecks, woven fabric twill, ceramic glaze undulations, brushed metal grain).',
    '- Do NOT invent synthetic texture or blur real texture; keep exact 1:1 pixel alignment, camera framing, lens perspective, and leave everything outside the editable surface(s) 100% untouched.',
  ].join('\n');
}

/**
 * For glass, ceramic glaze, metallic, acrylic, or glossy/coated surfaces: creates a physically accurate
 * pure pitch-black surface plate reflecting the ACTUAL surrounding environment, windows, and props
 * visible in the photograph so optical reflections & glare can be separated cleanly in linear light.
 */
export function buildBlackPlatePrompt(analysis: StructuralAnalysis): string {
  const finishHint =
    analysis.material === 'glass_screen'
      ? 'turned-off pure pitch-black OLED glass display (anti-reflective coated smartphone/laptop cover glass)'
      : analysis.material === 'metallic'
        ? 'pure pitch-black anodized/polished metallic finish with authentic anisotropic specular sheen'
        : analysis.material === 'ceramic'
          ? 'pure pitch-black glazed ceramic/porcelain finish with crisp soft-edged studio glaze reflections'
          : 'pure pitch-black glossy/satin varnished surface matching the real material sheen in the photo';

  return [
    `Edit ONLY the editable mockup surface(s) of this photograph so the underlying material becomes a ${finishHint} (#000000 diffuse albedo) to isolate 100% real optical reflections and glare.`,
    `Target editable surface(s): ${analysis.surfacesDescription}.`,
    'CRITICAL REALISM RULES:',
    '- Make unreflected shadow regions of the target surface TRUE deep pure black (#000000) with ZERO milky grey haze.',
    '- Physically reflect the ACTUAL surrounding environment and light sources present in THIS exact photograph: nearby physical objects/props (in accurate mirrored perspective and soft distance blur), the true direction of window/sunlight beams, subtle sky/ceiling Fresnel sheen at oblique camera angles, and any real glare or subtle lens micro-imperfections naturally present in the photo.',
    '- NEVER add artificial generic diagonal white stripes, fake geometric lens flares, or invented objects not belonging to this scene.',
    '- Maintain EXACT 1:1 pixel alignment, camera framing, bezels, occluders, and leave everything outside the target surface(s) 100% untouched.',
  ].join('\n');
}

const physical = 'Use the physical first surface, ignoring printed content, screens, shadows and reflections. Glass is opaque for geometry. Keep ridges, page curls, the central gutter, fabric drape and fine folds. Register to the entire input photograph without cropping, scaling or legends.';

export function buildSurfaceNormalsPrompt() {
  return [
    'Predict a camera-space 3D normal map at every pixel. X points right, Y up, Z toward viewer.',
    'Unit vectors as RGB bytes: R=127.5*(1-nx), G=127.5*(1+ny), B=127.5*(1+nz).',
    'Left is (255,128,128), right is (0,128,128), front is (128,128,255), upward is (128,255,128). No shading or texture.',
    physical,
  ].join(' ');
}

export function buildMetricDepthPrompt() {
  return [
    'Predict monocular metric depth as a smooth RGB rainbow with these distance anchors in meters:',
    '0 black, 0.38 dark red, 0.80 red, 1.28 orange, 1.83 yellow, 2.47 yellow-green, 3.23 green, 4.14 aquamarine, 5.28 cyan, 6.73 sky blue, 8.71 blue, 11.6 violet, 16.5 magenta, 27.4 pink, 50 pale pink, infinity white.',
    'No texture or illumination. Preserve abrupt depth changes at silhouettes.',
    physical,
  ].join(' ');
}
