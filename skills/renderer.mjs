// Browser entry for the local skill. Generation happens in the assistant's verified image tool.
import { readPsd } from 'ag-psd';
import { buildSceneFromMaps, mapPrompts } from '../src/engine/gemini/pipeline.ts';
import { buildStructureAnalysisPrompt } from '../src/engine/gemini/prompts.ts';
import { normalizeAnalysis } from '../src/engine/gemini/placementMasks.ts';
import { createFittedCanvasElement } from '../src/engine/gpu/SurfaceCompositor.ts';
import { imageExportSize } from '../src/engine/gpu/exportPlan.ts';
import { exportHighResImage } from '../src/engine/gpu/exporter.ts';
import { exportLayeredMockupPsd } from '../src/engine/gpu/psdExporter.ts';
import { exportMockupProject, importMockupProject } from '../src/engine/mockupArchive.ts';
import { safeFileName } from '../src/engine/fileName.ts';
import { encodeBitmap } from '../src/engine/imageUtils.ts';

export function plan(structure) {
  if (!structure) return buildStructureAnalysisPrompt();
  const a = normalizeAnalysis(structure);
  const shiny = a.hasSpecularGlare || a.placements.some(p => ['glass_screen', 'ceramic', 'metallic'].includes(p.material));
  const curved = a.placements.some(p => p.shape !== 'plane');
  return ['regions', 'white', 'black', 'normals', 'depth', 'cutout'].map(key => ({
    file: key + '.png',
    reference: ['regions', 'white'].includes(key) ? 'approved photo' : 'white.png',
    use: key === 'black' ? (shiny ? 'recommended' : 'optional') :
      key === 'cutout' ? 'for object isolation' :
      ['normals', 'depth'].includes(key) ? (curved ? 'recommended' : 'optional') : 'required',
    prompt: mapPrompts[key](a),
  }));
}

async function fromPhoto(photo, structure, maps, name) {
  for (const [kind, file] of Object.entries(maps)) {
    const header = new Uint8Array(await file.slice(0, 8).arrayBuffer());
    if (header.join() !== '137,80,78,71,13,10,26,10') throw Error('Expected a PNG for ' + kind);
  }
  const scene = await buildSceneFromMaps(photo, structure, maps);
  const errors = Object.entries(scene.layers.perception.errors);
  if (errors.length) throw Error(errors.map(([k, v]) => k + ' — ' + v).join('\n'));
  scene.name = safeFileName(name || 'mockup');
  return { scenes: [scene], activeSceneId: scene.id, layout: 'carousel' };
}

function describe(scene) {
  return {
    size: [scene.masterWidth, scene.masterHeight],
    boards: scene.surfaces.map((s, i) => ({
      board: i + 1, role: s.role || s.label, placements: s.placements?.length ?? 1, layers: s.elements.length,
    })),
  };
}

// Check the actual serialized documents, including each embedded child PSD.
async function verifyPsd(blob, scenes) {
  const options = { skipThumbnail: true, skipLayerImageData: true, skipCompositeImageData: true };
  const doc = readPsd(await blob.arrayBuffer(), options);
  const flatten = layers => layers.flatMap(l => [l, ...flatten(l.children || [])]);
  const layers = flatten(doc.children);
  const groups = layers.filter(l => l.children?.some(c => c.placedLayer && c.name?.includes('Edit Smart Object')));
  const expected = scenes.flatMap(s => s.surfaces).reduce((n, s) => n + (s.placements?.length ?? 1), 0);
  if (!expected || groups.length !== expected || doc.children.length !== scenes.length) {
    throw Error('The PSD is missing one or more editable surfaces.');
  }
  const designs = new Set();
  for (const group of groups) {
    if (!group.mask || !group.children.some(c => c.clipping && c.blendMode === 'multiply')) {
      throw Error('Missing surface mask or shadow layer.');
    }
    const id = group.children.find(c => c.placedLayer).placedLayer.id;
    if (designs.has(id)) continue;
    const linked = doc.linkedFiles?.find(f => f.id === id);
    if (!linked?.data || !readPsd(linked.data, options).children?.some(c => /^(Artwork |Guide )/.test(c.name))) {
      throw Error('A design is missing its embedded artwork or guide.');
    }
    designs.add(id);
  }
  return { size: [doc.width, doc.height], placements: groups.length, smartObjects: designs.size };
}

async function placeArt(scene, board, file, fit) {
  const s = scene.surfaces[board - 1];
  if (!s) throw Error('No such board. Inspect the project before placing artwork.');
  const image = await createImageBitmap(file);
  const media = {
    kind: 'image', name: 'Artwork', objectUrl: URL.createObjectURL(file),
    blob: file, width: image.width, height: image.height, mimeType: file.type,
  };
  image.close();
  const element = createFittedCanvasElement(media, s.aspectRatio);
  if (fit === 'contain') {
    const factor = Math.max(element.width, element.height);
    element.width /= factor;
    element.height /= factor;
  }
  s.elements = [element];
  s.media = media;
}

function download(format, blob, report) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = 'mockup.' + format;
  link.click();
  return { ...report, bytes: blob.size };
}

export async function prepare(job, files) {
  if (job.flat) return async () => {
    const image = await createImageBitmap(files[0]);
    const blob = await encodeBitmap(image, job.max, { type: 'image/png' });
    image.close();
    const check = await createImageBitmap(blob);
    const size = [check.width, check.height];
    check.close();
    return download('png', blob, { size });
  };
  const maps = Object.fromEntries(job.mapKeys.map((key, i) => [key, files[i + 1]]));
  const project = job.structure
    ? await fromPhoto(files[0], job.structure, maps, job.name)
    : await importMockupProject(files[0]);
  const index = job.scene ? job.scene - 1 : project.scenes.findIndex(s => s.id === project.activeSceneId);
  const scene = project.scenes[index];
  if (!scene) throw Error('No such view. Inspect the project for available views.');
  const info = { selected: index + 1, views: project.scenes.map(describe) };
  if (job.command === 'inspect') return info;

  // Only export selected images. Do not accidentally include a hidden gallery.
  const scenes = job.all ? project.scenes : [scene];
  if (job.template) {
    for (const s of scenes.flatMap(view => view.surfaces)) {
      s.elements = [];
      s.media = null;
    }
  }
  for (const [i, board] of job.boards.entries()) {
    await placeArt(scene, board, files[1 + job.mapKeys.length + i], job.fit);
  }
  const mediaByElementId = new Map();
  for (const surface of scenes.flatMap(s => s.surfaces)) {
    for (const { id, media } of surface.elements) {
      if (media.kind !== 'image') throw Error('Video artwork needs a chosen frame. Use the editor to select one.');
      if (!mediaByElementId.has(id)) mediaByElementId.set(id, await createImageBitmap(media.blob));
    }
  }
  const includeArtwork = mediaByElementId.size > 0;
  const render = { scene, mediaByElementId, onProgress: job.verbose ? n => console.log(n + '%') : undefined };
  const scaleMultiplier = imageExportSize(scene, job.max).scale;
  async function png(scale = scaleMultiplier) {
    return exportHighResImage({ ...render, scaleMultiplier: scale, format: 'image/png' });
  }

  // Send each verified document to the host separately, so 4K files need no base64 transport.
  return async format => {
    let blob, report;
    if (format === 'psd') {
      ({ blob } = await exportLayeredMockupPsd({
        ...render, scenes, maxDimension: job.max, includeArtwork, includeProcessedMaps: job.processedMaps,
      }));
      report = await verifyPsd(blob, scenes);
    } else if (format === 'mckp') {
      const previewPngBlob = includeArtwork ? (await png(imageExportSize(scene, 512).scale)).blob : undefined;
      ({ blob } = await exportMockupProject({ ...project, scenes, activeSceneId: scene.id }, {
        name: safeFileName(job.name), includeArtwork, previewPngBlob, staticBitmapsByElementId: mediaByElementId,
      }));
      const reopened = await importMockupProject(blob);
      if (JSON.stringify(reopened.scenes.map(describe)) !== JSON.stringify(scenes.map(describe))) {
        throw Error('The saved project did not retain its surfaces or artwork.');
      }
      report = { views: reopened.scenes.map(describe) };
    } else {
      const result = await png();
      blob = result.blob;
      const check = await createImageBitmap(blob);
      report = { size: [check.width, check.height] };
      check.close();
    }
    if (job.verbose) console.log('Saving ' + format);
    return download(format, blob, report);
  };
}
