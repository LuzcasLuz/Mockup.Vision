// In an isolated tab served by Vite: await import('/scripts/test-studio-browser.mjs').then(m=>m.checkStudio())
// No credentials or provider calls. Exercises the production WASM worker, GPU, project and Adobe file writer.
import { readPsd } from 'ag-psd';
import { buildSceneFromPhoto, regenerateMap } from '../src/engine/gemini/pipeline.ts';
import { MockupGpuRenderer } from '../src/engine/gpu/MockupRenderer.ts';
import { renderMockupCanvas } from '../src/engine/gpu/exporter.ts';
import { exportDocument, exportEditableProject } from '../src/engine/gpu/documentExport.ts';
import { exportLayeredMockupPsd } from '../src/engine/gpu/psdExporter.ts';
import { mapNames } from '../src/engine/layers.ts';
import { releaseSceneUrls } from '../src/engine/project.ts';
import { exportMockupArchive, importMockupProject } from '../src/engine/mockupArchive.ts';
import { useAppStore } from '../src/store/useAppStore.ts';
import { blobToBase64, blobToRgba, encodeBitmap, loadImageDimensions } from '../src/engine/imageUtils.ts';

function expect(ok, message) {
  if (!ok) throw new Error(message);
}

// Run checkProjectLoading() from Home in a fresh, isolated browser profile.
export async function checkProjectLoading() {
  const state = useAppStore.getState;
  const input = document.querySelector('.home-actions input[type=file]');
  expect(input && state().stage === 'home', 'Start on Home');
  const transfer = async (sample, name) => {
    const response = await fetch('/examples/' + sample + '.mockup');
    expect(response.ok, 'Missing project fixture');
    const data = new DataTransfer();
    data.items.add(new File([await response.blob()], name));
    return data;
  };
  const waitForStudio = async (revision) => {
    const deadline = performance.now() + 10000;
    while (state().projectRevision === revision && performance.now() < deadline) {
      expect(!state().pendingLoad && !state().errorMessage, state().errorMessage || 'Unexpected load preview');
      await new Promise(resolve => requestAnimationFrame(resolve));
    }
    expect(state().stage === 'studio' && state().projectRevision === revision + 1, 'Expected one direct open');
  };
  const revision = state().projectRevision;
  input.files = (await transfer('terracotta-iphone', 'phone.mckp')).files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
  await waitForStudio(revision);
  const previousId = state().scene.id;
  const dataTransfer = await transfer('cotton-tote-fabric', 'tote.MCKUP');
  const target = document.querySelector('aside');
  for (const type of ['dragover', 'drop']) {
    const event = new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true });
    expect(!target.dispatchEvent(event), 'Unhandled ' + type);
  }
  await waitForStudio(revision + 1);
  expect(state().scene.id !== previousId && !state().hasUnsavedChanges, 'Drop did not replace the project');
}

const png = async (w, h, draw) => {
  const c = new OffscreenCanvas(w, h);
  const ctx = c.getContext('2d');
  ctx.scale(w / 640, h / 400);
  draw(ctx);
  return c.convertToBlob({ type: 'image/png' });
};
const fill = (ctx, color, x = 0, y = 0, w = 640, h = 400) => {
  ctx.fillStyle = color;
  ctx.fillRect(x, y, w, h);
};
function requestedMap(prompt) {
  if (prompt.toLowerCase().includes('printable alpha mask')) return 'mask';
  if (prompt.includes('segmentation')) return 'regions';
  if (prompt.includes('camera-space')) return 'normals';
  if (prompt.includes('metric depth')) return 'depth';
  if (prompt.includes('transparent RGBA')) return 'cutout';
  if (prompt.includes('pitch-black')) return 'black';
  return 'white';
}
async function nativeMaskPixels(blob) {
  const { rgba, width, height } = await blobToRgba(blob);
  expect(width === 640 && height === 400, 'Mask was resized to ' + width + ' × ' + height);
  return rgba;
}
function compareAlpha(source, pixels, label, channel = 3) {
  for (let i = 0; i < source.length; i += 4) {
    const actual = pixels[i + channel];
    const expected = source[i + 3];
    if (actual !== expected) throw new Error(`${label} changed alpha at pixel ${i / 4} from ${expected} to ${actual}`);
  }
}
async function checkSourceMask(scene, sourceMask, edgeX, edgeY) {
  const { perception, maskBlob } = scene.layers;
  expect(perception.maskSource === 'mask' && perception.maps.mask, 'Missing original AI mask');
  const source = await nativeMaskPixels(sourceMask);
  expect(source[4 * (640 * edgeY + edgeX) + 3] === 96, 'Missing fractional edge in fixture');
  compareAlpha(source, await nativeMaskPixels(perception.maps.mask), 'Source PNG');
  compareAlpha(source, await nativeMaskPixels(maskBlob), 'Packed mask');
  // Debug view 16 emits the mask texture's alpha as grayscale, before lighting and film.
  const canvas = new OffscreenCanvas(640, 400);
  const renderer = new MockupGpuRenderer(canvas);
  try {
    await renderer.loadScene(scene);
    renderer.render(scene, { debugView: 16, supersample: false });
    const ctx = new OffscreenCanvas(640, 400).getContext('2d');
    ctx.drawImage(canvas, 0, 0);
    compareAlpha(source, ctx.getImageData(0, 0, 640, 400).data, 'GPU coverage', 0);
  } finally {
    renderer.dispose();
  }
  return source;
}
const pages = {
  geometryMode: 'irregular',
  material: 'matte_paper',
  surfaceCount: 2,
  hasSpecularGlare: true,
  placements: ['left', 'right'].map((side, i) => {
    const x = 100 + i * 400;
    return {
      object: 1,
      product: 'book',
      role: 'page-' + side,
      description: side + ' page',
      shape: 'fold',
      aspect: 0.8,
      corners: [
        [x, 100],
        [x + 400, 100],
        [x + 400, 900],
        [x, 900],
      ],
    };
  }),
};
async function pageImages(width) {
  const height = (width * 5) / 8;
  const draw = (c) => {
    fill(c, '#243849');
    fill(c, '#fff', 64, 40, 512, 320);
    fill(c, '#243849', 400, 104, 28, 70);
  };
  const masterBlob = await png(width, height, draw);
  const sourceMask = await png(640, 400, (c) => {
    fill(c, '#ffffff60', 64, 40, 1, 320);
    fill(c, '#fff', 65, 40, 511, 320);
    c.clearRect(400, 104, 28, 70);
  });
  const input = {
    regions: (c) => {
      fill(c, 'black');
      fill(c, 'red', 64, 40, 256, 320);
      fill(c, 'lime', 320, 40, 256, 320);
      fill(c, '#fff', 400, 104, 28, 70);
    },
    normals: (c) => fill(c, '#8080ff'),
    depth: (c) => {
      fill(c, '#00ff00');
      fill(c, '#ff8000', 64, 40, 512, 320);
    },
    white: draw,
    black: (c) => fill(c, 'black'),
    cutout: (c) => {
      fill(c, '#fff', 60, 36, 520, 328);
      c.clearRect(400, 104, 28, 70);
    },
  };
  const maps = { mask: (await blobToBase64(sourceMask)).base64 };
  for (const [name, fn] of Object.entries(input))
    maps[name] = (await blobToBase64(await png(640, 400, fn))).base64;
  return { masterBlob, sourceMask, maps };
}

const generatedPart = (part) => Response.json({ candidates: [{ content: { parts: [part] } }] });
const mapResponse = (data) => Response.json({
  steps: [{ type: 'model_output', content: [{ type: 'image', mime_type: 'image/png', data }] }],
});

export async function fixture(width = 640, failDepth = false) {
  const { masterBlob, sourceMask, maps } = await pageImages(width);
  const orig = window.fetch;
  const calls = [];
  window.fetch = async (url, opts) => {
    if (new URL(url, location.href).hostname !== 'generativelanguage.googleapis.com') return orig(url, opts);
    const payload = JSON.parse(opts.body);
    if (payload.contents) {
      calls.push('structure');
      return generatedPart({ text: JSON.stringify(pages) });
    }
    const key = requestedMap(payload.input[1].text);
    calls.push(key);
    if (failDepth && key === 'depth' && calls.filter((k) => k === key).length === 1)
      return new Response('', { status: 429 });
    return mapResponse(maps[key]);
  };
  const mediaByElementId = new Map();
  try {
    let scene = await buildSceneFromPhoto({ apiKey: 'fixture', masterBlob, onProgress: () => {} });
    expect(new Set(calls).size === 8 && calls.length === 8, 'Unexpected map requests ' + JSON.stringify(calls));
    if (failDepth) {
      const { layers } = scene;
      expect(
        layers.perception.errors.depth?.includes('429') && !layers.depthBlob && !layers.perception.maps.depth,
        'Failed request was not exposed correctly'
      );
    } else
      expect(!Object.keys(scene.layers.perception.errors).length, JSON.stringify(scene.layers.perception.errors));
    expect(scene.surfaces.length === 2, 'Page separation failed');
    for (const [i, surface] of scene.surfaces.entries()) {
      const id = 'fixture-' + i,
        blob = await png(256, 320, (c) => fill(c, i ? '#0050fd' : '#ed2108'));
      mediaByElementId.set(id, await createImageBitmap(blob));
      const media = {
        kind: 'image',
        name: id,
        objectUrl: URL.createObjectURL(blob),
        blob,
        mimeType: blob.type,
        width: 256,
        height: 320,
      };
      surface.media = media;
      surface.elements = [{ id, x: 0.5, y: 0.5, width: 1, height: 1, rotation: 0, opacity: 1, media }];
    }
    if (width === 640) {
      scene = await regenerateMap('fixture', scene, 'depth');
      expect(calls.length === 9 && calls.at(-1) === 'depth', 'Retry requested unrelated maps');
      expect(scene.surfaces[1].elements[0].id === 'fixture-1', 'Retry lost artwork');
      expect(scene.layers.depthBlob && !scene.layers.perception.errors.depth, 'Retry did not restore depth');
    }
    return { scene, mediaByElementId, calls, sourceMask };
  } finally {
    window.fetch = orig;
  }
}
export async function checkRejectedMapRetry() {
  const { masterBlob, sourceMask, maps } = await pageImages(640);
  const orig = window.fetch;
  const calls = [], masks = [], passes = [];
  const privateEcho = 'PRIVATE-REFERENCE-DO-NOT-DISPLAY';
  window.fetch = async (url, opts) => {
    const { hostname, pathname } = new URL(url, location.href);
    if (hostname !== 'generativelanguage.googleapis.com') return orig(url, opts);
    const payload = JSON.parse(opts.body);
    if (payload.generationConfig?.responseMimeType === 'application/json') {
      calls.push('structure');
      return generatedPart({ text: JSON.stringify(pages) });
    }
    const key = requestedMap((payload.input ?? payload.contents[0].parts)[1].text);
    calls.push(key);
    if (key !== 'mask') return mapResponse(maps[key]);
    masks.push({ pathname, payload });
    if (masks.length === 1) {
      return Response.json({
        error: { status: 'INVALID_ARGUMENT', message: 'Invalid response_format.background ' + privateEcho },
      }, { status: 400 });
    }
    return generatedPart({ inlineData: { mimeType: 'image/png', data: maps.mask } });
  };
  const request = {
    apiKey: 'fixture', masterBlob, onProgress: () => {},
    onPass: (kind, blob) => passes.push({ kind, blob }),
  };
  let scene;
  try {
    let failure;
    try {
      scene = await buildSceneFromPhoto(request);
    } catch (error) {
      failure = error.message;
    }
    expect(calls.join(',') === 'structure,regions,mask', 'Repeated a rejected map without user retry');
    expect(failure?.includes(mapNames.mask) && failure.includes('HTTP 400') && /output settings/i.test(failure),
      'Missing rejected map name, HTTP status or reason');
    expect(!failure.includes(privateEcho) && !failure.includes('response_format'), 'Raw provider error leaked');
    expect(passes.length === 1 && passes[0].kind === 'regions', 'Wrong passes before the rejected mask');

    // Simulate the explicit Retry action on the same master and resume the pipeline.
    scene = await buildSceneFromPhoto(request);
    expect(calls[3] === 'mask' && calls.length === 9 && new Set(calls).size === 8 && masks.length === 2,
      'Retry did not reuse completed requests ' + JSON.stringify(calls));
    const [initial, retry] = masks;
    expect(initial.pathname.endsWith('/interactions') && retry.pathname.endsWith(':generateContent'),
      'Mask retry reused the rejected endpoint');
    const { imageConfig } = retry.payload.generationConfig;
    expect(imageConfig.background === 'TRANSPARENT' && imageConfig.imageSize === initial.payload.response_format.image_size &&
      !('imageOutputOptions' in imageConfig), 'Retry lost transparency, resolution or compatible settings');
    expect(retry.payload.contents[0].parts[0].inlineData.data === initial.payload.input[0].data,
      'Settings retry changed the reference');
    expect(scene.layers.perception.maskSource === 'mask' && !Object.keys(scene.layers.perception.errors).length,
      'Retry failed to recover the scene');
    compareAlpha(await nativeMaskPixels(sourceMask), await nativeMaskPixels(scene.layers.maskBlob), 'Recovered mask');
    const delivered = passes.slice(1);
    expect(delivered.length === 7 && new Set(delivered.map(({ kind }) => kind)).size === 7 &&
      delivered.every(({ kind, blob }) => blob instanceof Blob && blob === scene.layers.perception.maps[kind]),
      'Missing or duplicate passes on recovery');
    return { failure, calls, passes: passes.map(({ kind }) => kind) };
  } finally {
    window.fetch = orig;
    if (scene) releaseSceneUrls(scene, []);
  }
}

export async function checkOversizeMapRetry() {
  const alpha = await createImageBitmap(await png(2048, 1280, ctx => fill(ctx, '#ffffff60')));
  try {
    const reference = await encodeBitmap(alpha, 2048, 'reference');
    expect(reference.type === 'image/png' && (await blobToRgba(reference)).rgba[3] === 96,
      'Compression flattened a transparent reference');
  } finally {
    alpha.close();
  }
  const { masterBlob, maps } = await pageImages(4096);
  const orig = window.fetch;
  const calls = [], inputs = [];
  const request = { apiKey: 'fixture', masterBlob, onProgress: () => {} };
  let scene;
  window.fetch = async (url, opts) => {
    if (new URL(url, location.href).hostname !== 'generativelanguage.googleapis.com') return orig(url, opts);
    const payload = JSON.parse(opts.body);
    if (payload.generationConfig?.responseMimeType === 'application/json') {
      calls.push('structure');
      return generatedPart({ text: JSON.stringify(pages) });
    }
    const parts = payload.input ?? payload.contents[0].parts;
    const key = requestedMap(parts[1].text);
    calls.push(key);
    const data = parts[0].data ?? parts[0].inlineData.data;
    if (['regions', 'mask', 'cutout'].includes(key)) {
      const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
      const type = parts[0].mime_type ?? parts[0].inlineData.mimeType;
      expect(type === 'image/jpeg', 'Expected a compact 4K photo reference');
      const { width } = await loadImageDimensions(new Blob([bytes], { type }));
      const size = payload.response_format?.image_size ?? payload.generationConfig.imageConfig.imageSize;
      inputs.push({ key, width, size });
      if (width > 2048) return Response.json({ error: { message: 'Request payload size exceeds the limit' } }, { status: 400 });
    }
    return payload.contents ? generatedPart({ inlineData: { mimeType: 'image/png', data: maps[key] } }) : mapResponse(maps[key]);
  };
  try {
    let failure;
    try { scene = await buildSceneFromPhoto(request); } catch (err) { failure = err.message; }
    expect(calls.join(',') === 'structure,regions' && failure?.includes('Surface IDs') &&
      failure.includes('HTTP 400') && failure.includes('4K'), 'Missing 4K rejection or automatic retry');
    scene = await buildSceneFromPhoto(request);
    expect(scene.masterWidth === 4096 && inputs.length === 4 && inputs[0].width === 4096 &&
      inputs.slice(1).every(i => i.width === 2048) && inputs.every(i => i.size === '4K'),
      'Input size recovery changed the requested output or master ' + JSON.stringify(inputs));
    expect(calls.length === 9 && !Object.keys(scene.layers.perception.errors).length, 'Repeating successful maps');
    return { failure, inputs };
  } finally {
    window.fetch = orig;
    if (scene) releaseSceneUrls(scene, []);
  }
}

export async function checkStudio() {
  const opts = await fixture();
  const { scene, calls } = opts;
  const milestones = [];
  const job = { scene, mediaByElementId: opts.mediaByElementId, includeArtwork: true, maxDimension: 768,
    onProgress: percent => milestones.push(percent) };
  function checkProgress() {
    expect(milestones.length > 3 && milestones.at(-1) === 100 &&
      milestones.every((p, i) => p >= (milestones[i - 1] ?? 0) && p <= 100), 'Bad export milestones ' + milestones);
    expect([...opts.mediaByElementId.values()].every(bitmap => bitmap.width > 0), 'Export detached live artwork');
    milestones.length = 0;
  }
  const archive = await exportEditableProject({ scenes: [scene], activeSceneId: scene.id, layout: 'carousel' }, job);
  checkProgress();
  const reopened = (await importMockupProject(archive.blob)).scenes[0];
  expect(
    Object.keys(reopened.layers.perception.maps).length === 7 && reopened.surfaces[1].elements.length === 1,
    'Archive lost maps or art'
  );
  const source = await checkSourceMask(reopened, opts.sourceMask, 64, 200);
  const output = await renderMockupCanvas(opts);
  const canvas = new OffscreenCanvas(640, 400),
    ctx = canvas.getContext('2d');
  ctx.drawImage(output.canvas, 0, 0);
  const pixels = ctx.getImageData(0, 0, 640, 400).data;
  const rgb = (x, y) => [...pixels.slice(4 * (640 * y + x), 4 * (640 * y + x) + 3)];
  const l = rgb(160, 200),
    r = rgb(480, 200),
    o = rgb(414, 142);
  expect(l[0] > l[2] + 80 && r[2] > r[0] + 80 && o[2] < 140, 'Wrong projection ' + JSON.stringify({ l, r, o }));
  expect(rgb(67, 200)[2] < 115, 'False reflection at high contrast page boundary');
  const blob = await exportDocument({ ...job, kind: 'psd', scenes: [scene] });
  checkProgress();
  const doc = readPsd(await blob.arrayBuffer(), { useImageData: true, useRawThumbnail: true });
  expect(doc.imageResources?.thumbnailRaw?.width === 160, 'Missing PSD preview');
  const layers = doc.children[0].children;
  const flatten = (arr) => arr.flatMap((layer) => [layer, ...flatten(layer.children ?? [])]);
  const all = flatten(layers);
  const designs = all.filter((x) => x.placedLayer && x.name.includes('Edit Smart Object'));
  expect(
    designs.length === 2 &&
      doc.linkedFiles.length === 2 &&
      designs.every((design) => doc.linkedFiles.some((file) =>
        file.id === design.placedLayer.id && file.name.endsWith('.psd'))) &&
      designs[0].placedLayer.id !== designs[1].placedLayer.id,
    'Smart Objects are not independent'
  );
  for (const item of doc.linkedFiles.filter((f) => f.name.endsWith('.psd'))) {
    const child = readPsd(item.data, {
      skipLayerImageData: true,
      skipCompositeImageData: true,
      skipThumbnail: true,
    });
    expect(
      child.children.some((l) => l.name.includes('Artwork')),
      'Missing editable artwork'
    );
  }
  expect(all.filter((x) => x.mask).length === 2, 'Missing page masks');
  expect(
    !all.some((layer) => /source maps|Project maps|Processed maps/.test(layer.name)),
    'Unexpected map group in standard PSD'
  );
  expect(
    all.filter((layer) => layer.clipping && layer.blendMode === 'multiply').length === 2 &&
      all.filter((layer) => layer.clipping && layer.blendMode === 'screen').length === 2,
    'Missing editable shadows or reflections'
  );
  let max = 0,
    mean = 0;
  for (let i = 0; i < pixels.length; i++) {
    const d = Math.abs(pixels[i] - doc.imageData.data[i]);
    mean += d;
    max = Math.max(d, max);
  }
  mean /= pixels.length;
  expect(mean < 0.8, 'Composite does not match still export ' + mean);
  // Independently composite the parsed layers, ignoring the preview bitmap.
  const live = layers.filter((layer) => !layer.hidden);
  const frame = Float32Array.from(live.shift().imageData.data);
  const pageMasks = new Uint16Array(frame.length);
  for (const group of live) {
    const art = group.children[0];
    if (art.placedLayer) {
      const mask = group.mask.imageData;
      for (let i = 0; i < mask.width * mask.height; i++) {
        const src = i * 4,
          dst =
            ((group.mask.top + Math.floor(i / mask.width)) * doc.width + group.mask.left + (i % mask.width)) * 4;
        pageMasks[dst] += mask.data[src];
        const coverage = (mask.data[src] * art.imageData.data[src + 3]) / 65025;
        for (let channel = 0; channel < 3; channel++) {
          let value = art.imageData.data[src + channel];
          for (const effect of group.children.slice(1)) {
            const k = effect.imageData.data[src + channel] / 255;
            value += effect.opacity * (effect.blendMode === 'screen' ? (255 - value) * k : value * (k - 1));
          }
          frame[dst + channel] += coverage * (value - frame[dst + channel]);
        }
      }
    } else
      for (const effect of group.children) {
        for (let i = 0; i < frame.length; i++) {
          if (i % 4 === 3) continue;
          const k = effect.imageData.data[i] / 255;
          frame[i] = effect.blendMode === 'screen' ? frame[i] + (255 - frame[i]) * k : frame[i] * k;
        }
      }
  }
  compareAlpha(source, pageMasks, 'PSD page masks', 0);
  const stackError = frame.reduce((sum, v, i) => sum + Math.abs(pixels[i] - Math.round(v)), 0) / pixels.length;
  expect(stackError < 1, 'Visible layers differ from composition ' + stackError);
  useAppStore.getState().openSceneInStudio(reopened);
  return {
    calls,
    l,
    r,
    o,
    bytes: blob.size,
    groups: layers.map((x) => x.name),
    smartObjects: designs.length,
    mean,
    max,
    stackError,
  };
}
export async function checkEmptyPreview() {
  const { scene, mediaByElementId, sourceMask } = await fixture();
  const empty = {
    ...scene,
    compositing: { ...scene.compositing, filmStrength: 0 },
    surfaces: scene.surfaces.map((s) => ({ ...s, elements: [], media: undefined })),
  };
  const source = await nativeMaskPixels(sourceMask);
  const canvas = new OffscreenCanvas(640, 400);
  const ctx = new OffscreenCanvas(640, 400).getContext('2d', { willReadFrequently: true });
  const pixels = (image) => {
    ctx.drawImage(image, 0, 0);
    return ctx.getImageData(0, 0, 640, 400).data;
  };
  const at = (x, y) => 4 * (y * 640 + x);
  // Each fixture page has a clean white interior. Require contrast on both
  // axes without tying the test to a particular square size or grid phase.
  function checkerContrast(image, left) {
    let across = 0, down = 0;
    for (let y = 196; y < 324; y++) {
      for (let x = left; x < left + 128; x++) {
        const value = image[at(x, y)];
        across = Math.max(across, Math.abs(value - image[at(left, y)]));
        down = Math.max(down, Math.abs(value - image[at(x, 196)]));
      }
    }
    return Math.min(across, down);
  }
  const renderer = new MockupGpuRenderer(canvas, { preview: true });
  const draw = (frame, debugView = 0, previewBlank) => {
    renderer.render(frame, { debugView, supersample: false, previewBlank });
    return pixels(canvas);
  };
  try {
    await renderer.loadScene(empty);
    const photo = draw(empty, 5);
    const preview = draw(empty);
    const contrast = [checkerContrast(preview, 128), checkerContrast(preview, 384)];
    expect(contrast.every((n) => n > 5), 'Missing projected checker on empty page ' + contrast);
    expect(checkerContrast(draw(empty, 0, false), 128) < 2, 'Preview override did not hide checker');
    for (let i = 0; i < source.length; i += 4) {
      if (source[i + 3]) continue;
      for (let c = 0; c < 3; c++) {
        expect(Math.abs(preview[i + c] - photo[i + c]) <= 1, 'Checker leaked into background or hole');
      }
    }
    compareAlpha(source, draw(empty, 16), 'Empty preview coverage', 0);

    const left = scene.surfaces[0];
    renderer.uploadSurfaceMedia(0, mediaByElementId.get(left.elements[0].id), false);
    const mixed = draw({ ...empty, surfaces: [left, empty.surfaces[1]] });
    const p = at(173, 221);
    expect(mixed[p] > mixed[p + 2] + 80 && checkerContrast(mixed, 128) < 3, 'Checker remained under artwork');
    expect(checkerContrast(mixed, 384) > 5, 'Artwork hid checker on the other page');
    renderer.clearSurfaceMedia(0);
    expect(checkerContrast(draw(empty), 128) > 5, 'Clearing artwork did not restore checker');

    const plainCanvas = new OffscreenCanvas(640, 400);
    const plain = new MockupGpuRenderer(plainCanvas);
    try {
      await plain.loadScene(empty);
      plain.render(empty, { supersample: false });
      const normal = pixels(plainCanvas);
      plain.render(empty, { previewBlank: true, supersample: false });
      expect(checkerContrast(pixels(plainCanvas), 128) > 5, 'Loupe override did not show checker');
      const output = await renderMockupCanvas({ scene: empty, mediaByElementId: new Map() });
      const exported = pixels(output.canvas);
      for (const image of [normal, exported]) {
        for (const x of [128, 384]) {
          expect(image[at(x, 200)] >= 254 && checkerContrast(image, x) < 2, 'Checker leaked into production render');
        }
      }
    } finally {
      plain.dispose();
    }
    return { contrast, maskPreserved: true, exportClean: true };
  } finally {
    renderer.dispose();
    mediaByElementId.forEach((image) => image.close());
    releaseSceneUrls(scene, []);
  }
}

export async function checkMaskOffset() {
  const opts = await fixture();
  const { scene, mediaByElementId } = opts;
  const original = await nativeMaskPixels(opts.sourceMask);
  const at = (x, y = 200) => 4 * (640 * y + x);
  const adjusted = (maskOffset) => ({
    ...scene,
    compositing: { ...scene.compositing, maskOffset, filmStrength: 0, shadowStrength: 0, reflectionStrength: 0 },
  });
  const canvas = new OffscreenCanvas(640, 400);
  const renderer = new MockupGpuRenderer(canvas, { preview: true });
  const ctx = new OffscreenCanvas(640, 400).getContext('2d', { willReadFrequently: true });
  const draw = (offset, debugView = 16) => {
    renderer.render(adjusted(offset), { debugView, supersample: false });
    ctx.drawImage(canvas, 0, 0);
    return ctx.getImageData(0, 0, 640, 400).data;
  };
  const seam = (mask) => mask[at(319)] === 255 && mask[at(320)] === 255;
  const red = (art, p) => art[p] > art[p + 2] + 80;
  const blue = (art, p) => art[p + 2] > art[p] + 80;
  try {
    // One load: interactive slider changes must not re-decode the scene or accumulate.
    await renderer.loadScene(scene);
    scene.surfaces.forEach((s, i) => renderer.uploadSurfaceMedia(i, mediaByElementId.get(s.elements[0].id), false));
    compareAlpha(original, draw(0), 'Initial coverage', 0);
    const fractional = draw(0.5)[at(576)];
    expect(fractional > 0 && fractional < 255, 'Subpixel expansion snapped to an integer');
    const expanded = draw(4), painted = draw(4, 0);
    expect(renderer.previewPlacementIndex(578 / 640, 0.5) === 1, 'Expanded edge is not selectable');
    expect(seam(expanded) && expanded[at(62)] > 240 && expanded[at(578)] > 240 && expanded[at(581)] < 15,
      'Wrong extent after expansion');
    expect(expanded[at(402, 140)] > 240 && expanded[at(414, 140)] === 0, 'Wrong hole after expansion');
    expect(red(painted, at(62)) && blue(painted, at(578)) && blue(painted, at(402, 140)) &&
      red(painted, at(319)) && blue(painted, at(320)), 'Expansion lost page ownership');
    const inset = draw(-4), shrunk = draw(-4, 0);
    expect(renderer.previewPlacementIndex(573 / 640, 0.5) === -1, 'Eroded edge is still selectable');
    expect(seam(inset) && !inset[at(66)] && !inset[at(573)] && !inset[at(398, 140)] && inset[at(571)] > 240,
      'Contraction opened the gutter or failed to inset the hole or sides');
    expect(!red(shrunk, at(66)) && !blue(shrunk, at(573)) && !blue(shrunk, at(398, 140)) &&
      red(shrunk, at(319)) && blue(shrunk, at(320)), 'Wrong artwork after contraction');
    compareAlpha(original, draw(0), 'Reset coverage', 0);
  } finally {
    renderer.dispose();
  }

  const archive = await exportMockupArchive(adjusted(4), { includeArtwork: true });
  const reopened = (await importMockupProject(archive.blob)).scenes[0];
  expect(reopened.compositing.maskOffset === 4, 'Lost offset on reopen');
  compareAlpha(original, await nativeMaskPixels(reopened.layers.maskBlob), 'Offset baked into archive');
  const { canvas: output } = await renderMockupCanvas({ ...opts, scene: reopened });
  const png = await output.convertToBlob({ type: 'image/png' });
  const { rgba } = await blobToRgba(png);
  expect(red(rgba, at(62)) && blue(rgba, at(578)) && blue(rgba, at(402, 140)) && !blue(rgba, at(414, 140)),
    'PNG missed the offset on the border or hole');
  const result = await exportLayeredMockupPsd({ ...opts, scene: reopened, includeProcessedMaps: true });
  const doc = readPsd(await result.blob.arrayBuffer(), { useImageData: true, skipThumbnail: true });
  compareAlpha(original, await nativeMaskPixels(reopened.layers.perception.maps.mask), 'Project source');
  const layers = doc.children[0].children;
  expect(doc.linkedFiles.length === 2 && !layers.some((l) => /source maps|Project maps/.test(l.name)),
    'Optional processed maps must not embed source maps');
  const pages = layers.filter((l) => l.mask).sort((a, b) => a.mask.left - b.mask.left);
  const maps = layers.find((l) => l.name === 'Processed maps');
  expect(maps?.hidden && maps.children.some((l) => l.name === 'UV · R = U, G = V'), 'Missing UV map');
  expect(maps.children.some((l) => l.name === 'Occlusions' && l.imageData.data[4 * (142 * 640 + 414)] === 255),
    'Occlusion mask not preserved');
  const coverage = maps.children.find((l) => l.name === 'Coverage');
  const value = ({ mask: { imageData, left, top } }, x, y = 200) =>
    imageData.data[4 * ((y - top) * imageData.width + x - left)];
  expect(pages.length === 2 && value(pages[0], 62) > 240 && value(pages[1], 578) > 240 &&
    value(pages[1], 402, 140) > 240 && !value(pages[1], 414, 140), 'PSD page masks missed the offset');
  expect(value(pages[0], 319) === 255 && value(pages[1], 320) === 255 &&
    !value(pages[0], 320) && !value(pages[1], 319), 'PSD offset changed the page seam');
  expect(coverage.imageData.data[at(578)] > 240 && coverage.imageData.data[at(402, 140)] > 240,
    'PSD coverage does not include expansion');
  return { offset: reopened.compositing.maskOffset, pageMasks: pages.length, originalPreserved: true };
}

export async function checkCutoutPsd() {
  const opts = await fixture(640, true);
  opts.scene.transparentBg = true;
  const result = await exportLayeredMockupPsd(opts);
  const doc = readPsd(await result.blob.arrayBuffer(), { useImageData: true, skipThumbnail: true });
  const layers = doc.children[0].children;
  const group = layers.find((l) => l.name === 'Isolated object · editable');
  expect(
    group.mask.imageData.width === doc.width && group.mask.imageData.height === doc.height,
    'Wrong object mask size'
  );
  const alpha = doc.imageData.data;
  for (let k = 3; k < alpha.length; k += 4) {
    expect(alpha[k] === group.mask.imageData.data[k - 3], 'Alpha differs from mask');
  }
  expect(
    alpha[3] === 0 && alpha[4 * (Math.floor(doc.width / 2) + Math.floor(doc.height / 2) * doc.width) + 3] === 255,
    'Lost transparency or product'
  );
  return { alphaMatches: true, recoveredDepth: true, width: doc.width, height: doc.height };
}

export async function checkGalleryPsd() {
  const opts = await fixture();
  const first = opts.scene;
  const second = { ...first, id: 'cropped', crop: { ...first.crop, x: 0.1, y: 0.1, w: 0.8, h: 0.8 } };
  const result = await exportLayeredMockupPsd({ ...opts, scene: second, scenes: [first, second] });
  const doc = readPsd(await result.blob.arrayBuffer(), { useImageData: true, skipThumbnail: true });
  expect(doc.children[0].hidden && !doc.children[1].hidden, 'Wrong active gallery photo');
  const active = doc.children[1].children;
  const base = active.find((l) => l.name === 'Base photo');
  expect(base.left === 64 && base.top === 40, 'Cropped base not centered');
  const original = active.find((l) => l.name === 'Full source photo');
  expect(
    original?.hidden && original.placedLayer.width === 640 && original.placedLayer.height === 400,
    'Missing original'
  );
  const designs = doc.linkedFiles.filter((f) => f.name.endsWith('.psd'));
  expect(designs.length === 2 && doc.linkedFiles.length === 3 &&
    doc.linkedFiles.some((file) => file.id === original.placedLayer.id && file.name === 'Photo.png'),
    'Expected two shared designs and the uncropped photo only');
  return {
    links: doc.linkedFiles.length,
    designs: designs.length,
    base: [base.left, base.top],
    visible: doc.children[1].name,
  };
}

export async function checkLarge(width) {
  const opts = await fixture(width);
  const size = await loadImageDimensions(opts.scene.layers.maskBlob);
  expect(size.width === 640 && size.height === 400, 'Mask did not retain the native model resolution');
  opts.scene.compositing.filmStrength = 0;
  opts.scene.compositing.maskOffset = 4;
  const { canvas } = await renderMockupCanvas(opts);
  const blob = await canvas.convertToBlob({ type: 'image/png' });
  const image = await loadImageDimensions(blob);
  expect(image.width === width && image.height === (width * 5) / 8, 'Incorrect PNG size');
  return { size, image, bytes: blob.size };
}

export async function checkLargePsd(width, save = false) {
  const opts = await fixture(width);
  opts.scene.compositing.filmStrength = 0;
  const result = await exportLayeredMockupPsd({ ...opts, maxDimension: width });
  const doc = readPsd(await result.blob.arrayBuffer(), {
    skipLayerImageData: true,
    skipCompositeImageData: true,
    skipThumbnail: true,
  });
  expect(doc.width === width && doc.height === (width * 5) / 8, 'Incorrect PSD dimensions');
  expect(
    doc.linkedFiles?.length === 2 && doc.linkedFiles.every((file) => file.name.endsWith('.psd')) &&
      !doc.children[0].children.some((layer) => /maps/i.test(layer.name)),
    'Unexpected PSD maps or missing designs'
  );
  if (save) {
    const { triggerBrowserDownload } = await import('../src/engine/gpu/exporter.ts');
    triggerBrowserDownload(result.blob, 'studio-layers-' + width + '.psd');
  }
  return { width: doc.width, height: doc.height, linkedFiles: doc.linkedFiles.length, bytes: result.blob.size };
}

export async function checkPreviews() {
  const { generateVariations } = await import('../src/engine/gemini/pipeline.ts');
  const sheet = await png(4096, 3072, (c) => {
    for (let y = 0; y < 4; y++)
      for (let x = 0; x < 4; x++) {
        fill(c, 'rgb(' + (60 + x * 60) + ',' + (20 + y * 60) + ',170)', x * 160, y * 100, 160, 100);
        fill(c, '#ffffff', x * 160 + 30, y * 100 + 15, 100, 70);
      }
  });
  const orig = window.fetch,
    encoded = await blobToBase64(sheet);
  let calls = 0;
  window.fetch = async (url, opts) => {
    if (new URL(url, location.href).hostname !== 'generativelanguage.googleapis.com') return orig(url, opts);
    calls++;
    return Response.json({
      candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: encoded.base64 } }] } }],
    });
  };
  try {
    const variations = await generateVariations({
      apiKey: 'fixture',
      aspectRatio: '4:3',
      prompt: 'blank postcards',
      onProgress: () => {},
    });
    expect(
      calls === 1 &&
        variations.length === 16 &&
        variations.every((t) => t.width * 3 === t.height * 4 && t.width > 890 && t.blob.type === 'image/png'),
      'Invalid 4K sheet'
    );
    useAppStore.setState({ stage: 'select_variation', variations, selectedVariationIds: [], aspectRatio: '4:3' });
    return { calls, count: variations.length, minWidth: Math.min(...variations.map((t) => t.width)) };
  } finally {
    window.fetch = orig;
  }
}

// Run in an isolated tab. A landscape image in a portrait cell reproduces the
// case where interpolating the two rectangle sizes used to stretch the photo.
export async function checkPreviewZoom() {
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  const portrait = { width: 480, height: 600, blob: await png(480, 600, c => fill(c, '#acb')) };
  const landscape = { width: 640, height: 480, blob: await png(640, 480, c => fill(c, '#fac')) };
  useAppStore.getState().restoreSelectionSession({
    tiles: Array.from({ length: 16 }, (_, i) => ({ id: i + 1, ...(i === 1 ? landscape : portrait) })),
    selectedVariationIds: [1], targetResolution: '4K', aspectRatio: '4:5',
  });
  const deadline = performance.now() + 5000;
  const find = selector => document.querySelector(selector);
  while (!find('.variation-wall') && performance.now() < deadline) await frame();
  const lens = find('.variation-cell:not([aria-hidden]) [aria-label="Zoom variation 2"]');
  expect(lens, 'Missing preview zoom');
  lens.focus({ preventScroll: true });
  await Promise.all(find('.variation-wall').getAnimations({ subtree: true }).map(a => a.finished.catch(() => {})));
  const click = element => element.dispatchEvent(new MouseEvent('click', { detail: 1, bubbles: true }));
  const dialog = () => find('dialog.variation-zoom[open]');
  const inspect = async () => {
    await frame();
    const image = dialog().querySelector('img');
    const animations = dialog().getAnimations({ subtree: true });
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
      expect(image.getAnimations().length > 0, 'Missing zoom transition');
    }
    for (const fraction of [0, 0.15, 0.5, 0.95]) {
      for (const a of animations) {
        a.pause();
        a.currentTime = a.effect.getTiming().duration * fraction;
      }
      const { width, height } = image.getBoundingClientRect();
      expect(Math.abs(width / height - 4 / 3) < 0.001, 'Zoom distorted the image');
    }
    animations.forEach(a => a.finish());
    await frame();
  };
  click(lens);
  await inspect();
  expect(useAppStore.getState().selectedVariationIds.join() === '1', 'Opening zoom changed the selection');
  click(dialog().querySelector('.variation-tile'));
  await frame();
  expect(dialog().querySelector('.variation-circle').textContent === '2', 'Selection order lost in zoom');
  click(dialog().querySelector('.variation-lens'));
  await inspect();
  while (dialog() && performance.now() < deadline) await frame();
  expect(!dialog() && lens.previousElementSibling.ariaPressed === 'true', 'Selection lost on return');
}

export async function checkMaterials() {
  const { colors } = await import('../src/engine/gemini/segmentation.ts');
  const parts = [
    [1, 'phone', 'screen', 'plane', 'glass_screen'],
    [2, 'laptop', 'screen', 'plane', 'glass_screen'],
    [3, 'carton', 'top', 'plane', 'kraft_cardboard'],
    [3, 'carton', 'front', 'plane', 'kraft_cardboard'],
    [3, 'carton', 'right', 'plane', 'kraft_cardboard'],
    [4, 'shirt', 'print', 'fold', 'fabric'],
    [5, 'bottle', 'label', 'cylinder', 'ceramic'],
    [6, 'poster', 'front', 'plane', 'matte_paper'],
    [7, 'phone', 'screen', 'plane', 'glass_screen'],
  ];
  const regions = parts.map(([object, product, role, shape, material], i) => {
    const x = 40 + i * 105;
    return {
      object,
      product,
      role,
      shape,
      material,
      description: product + ' ' + role,
      copyOf: i === 8 ? 1 : 0,
      aspect: 0.3,
      corners: [
        [x + 2, 150],
        [x + 87, 150],
        [x + 87, 850],
        [x + 2, 850],
      ],
    };
  });
  const analysis = { ...pages, placements: regions, surfaceCount: regions.length };
  const draw = (c, type) => {
    const transparent = type === 'mask' || type === 'object';
    if (!transparent) fill(c, type === 'labels' ? '#000' : '#191919');
    for (let i = 0; i < parts.length; i++) {
      const x = 25.6 + i * 67.2;
      const screen = parts[i][2] === 'screen';
      c.fillStyle = type === 'labels' ? 'rgb(' + colors[i].join(',') + ')' : '#fff';
      c.beginPath();
      c.roundRect(x, 60, 54.4, 280, screen ? 12 : 0);
      c.fill();
      if (screen) {
        if (transparent) c.clearRect(x + 16, 66, 22, 16);
        else fill(c, type === 'labels' ? '#fff' : '#191919', x + 16, 66, 22, 16);
      }
    }
    if (type === 'mask') {
      c.clearRect(25, 200, 1, 1);
      fill(c, '#ffffff60', 25, 200, 1, 1);
    }
  };
  const masterBlob = await png(640, 400, (c) => draw(c, 'master'));
  const sourceMask = await png(640, 400, (c) => draw(c, 'mask'));
  const maps = { mask: (await blobToBase64(sourceMask)).base64 };
  for (const [name, fn] of Object.entries({
    regions: (c) => draw(c, 'labels'),
    cutout: (c) => draw(c, 'object'),
    normals: (c) => {
      for (let x = 0; x < 640; x++)
        fill(c, 'rgb(' + (128 + Math.round(76 * Math.cos(x / 7))) + ',128,236)', x, 0, 1, 400);
    },
    depth: (c) => {
      for (let x = 0; x < 640; x++)
        fill(c, 'rgb(255,' + (60 + Math.round(40 * Math.sin(x / 10))) + ',0)', x, 0, 1, 400);
    },
    white: (c) => draw(c, 'master'),
    black: (c) => fill(c, 'black'),
  }))
    maps[name] = (await blobToBase64(await png(640, 400, fn))).base64;
  const orig = window.fetch;
  const calls = [];
  window.fetch = async (url, opts) => {
    if (new URL(url, location.href).hostname !== 'generativelanguage.googleapis.com') return orig(url, opts);
    const payload = JSON.parse(opts.body);
    if (payload.contents)
      return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(analysis) }] } }] });
    const key = requestedMap(payload.input[1].text);
    calls.push(key);
    return Response.json({ outputs: [{ type: 'image', mime_type: 'image/png', data: maps[key] }] });
  };
  try {
    const scene = await buildSceneFromPhoto({ apiKey: 'fixture', masterBlob, onProgress: () => {} });
    expect(new Set(calls).size === 7 && calls.length === 7, 'Unexpected material maps ' + JSON.stringify(calls));
    await checkSourceMask(scene, sourceMask, 25, 200);
    expect(scene.surfaces.length === 8 && scene.surfaces[0].placements.length === 2, 'Wrong grouping');
    const mediaByElementId = new Map();
    const palette = ['#ff0000', '#00ff00', '#0000ff', '#ffff00', '#00ffff', '#ff00ff', '#12ff31', '#ff1117'];
    for (const [i, surface] of scene.surfaces.entries()) {
      const id = 'media' + i,
        blob = await png(64, 64, (c) => fill(c, palette[i]));
      mediaByElementId.set(id, await createImageBitmap(blob));
      const media = {
        kind: 'image',
        name: id,
        objectUrl: URL.createObjectURL(blob),
        blob,
        mimeType: blob.type,
        width: 64,
        height: 64,
      };
      surface.media = media;
      surface.elements = [{ id, x: 0.5, y: 0.5, width: 1, height: 1, rotation: 0, opacity: 1, media }];
    }
    expect(
      scene.surfaces[5].placements[0].mesh.some((v) => Math.abs(v) > 0.001),
      'Fabric projection is flat'
    );
    scene.compositing.filmStrength = 0;
    scene.compositing.emissiveBoost = 0;
    const result = await renderMockupCanvas({ scene, mediaByElementId });
    const ctx = result.canvas.getContext('2d');
    const rgb = (x, y) => Array.from(ctx.getImageData(x, y, 1, 1).data.slice(0, 3));
    const samples = parts.map((_, i) => rgb(53 + 67 * i, 200));
    for (const [i, channels] of samples.entries()) {
      const expected = palette[i === 8 ? 0 : i];
      expect(
        channels.every((v, k) => Math.abs(v - parseInt(expected.slice(1 + k * 2, 3 + k * 2), 16)) < 80),
        'Slot ' + i + ' ' + JSON.stringify(samples)
      );
    }
    expect(rgb(52, 73)[0] < 50 && rgb(26, 60)[0] < 50, 'Notch or rounded corner was printed over');
    useAppStore.getState().openSceneInStudio(scene);
    return { keys: scene.surfaces.map((s) => s.artworkKey), samples, notch: rgb(52, 73) };
  } finally {
    window.fetch = orig;
  }
}
