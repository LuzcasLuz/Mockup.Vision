// Local regression checks for the export panel, encoder selection and layered PSD.
import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { readPsd, writePsdUint8Array } from 'ag-psd';

const vite = await createServer({
  configFile: false,
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});

try {
  const {
    longestSide, getNativeExportDimensions, imageExportSize, resolutionOptions,
    hasCutout, hasVideo, documentSize, videoExportPlans,
  } = await vite.ssrLoadModule('/src/engine/gpu/exportPlan.ts');
  const { buildFilmPsdLayers, offsetLayer } = await vite.ssrLoadModule('/src/engine/gpu/psdExporter.ts');
  const photo = (masterWidth, masterHeight) => ({
    masterWidth, masterHeight,
    crop: { x: 0, y: 0, w: 1, h: 1 },
    layers: {},
  });
  const poster = photo(1152, 864);
  const still = { elements: [{ media: { kind: 'image' } }] };
  const video = { elements: [{ media: { kind: 'video' } }] };
  assert.equal(hasVideo({ surfaces: [{ elements: [] }, still] }), false);
  assert.equal(hasVideo({ surfaces: [still, video] }), true);
  assert.deepEqual(resolutionOptions(1152), [{ label: '1K', value: 1024 }, { label: 'Original', value: 1152 }]);
  assert.deepEqual(resolutionOptions(2048).map(o => o.label), ['1K', '2K']);
  assert.deepEqual(resolutionOptions(3000).map(o => o.value), [1024, 2048, 3000]);
  assert.deepEqual(resolutionOptions(8192).map(o => o.label), ['1K', '2K', '4K', '8K']);
  assert.deepEqual(resolutionOptions(610, [480, 720, 1024]).map(o => o.value), [480, 610]);
  assert.deepEqual(imageExportSize(poster, 8192), { width: 1152, height: 864, scale: 1 });
  assert.deepEqual(imageExportSize(photo(1153, 865), 4096), { width: 1153, height: 865, scale: 1 });
  const cutout = {
    ...photo(4096, 3072), transparentBg: true,
    layers: { objectMaskBlob: new Blob(), objectBbox: [.2, .05, .8, .95] },
  };
  assert.equal([poster, cutout].some(hasCutout), true);
  assert.equal(hasCutout({ ...poster, transparentBg: true }), false);
  const cropped = { ...photo(7865, 4321), crop: { x: .07, y: .02, w: .9, h: .83 } };
  for (const scene of [poster, cropped, cutout]) {
    for (const cap of [1024, 2048, 4096, 8192]) {
      const { width, height, scale } = imageExportSize(scene, cap);
      assert.equal(Math.max(width, height) <= cap, true);
      assert.deepEqual(getNativeExportDimensions(scene, scale), { width, height });
    }
  }

  // The 60 fps profile only works at 1080p. Probing the other profiles throws.
  globalThis.VideoFrame = class {};
  globalThis.VideoEncoder = {
    async isConfigSupported(config) {
      if (config.codec !== 'avc1.4D0034') throw new Error('Unsupported codec');
      return { supported: config.framerate === 30 || longestSide(config) <= 1920, config };
    },
  };
  const native = { width: 4096, height: 2304 };
  const full = await videoExportPlans(native, 30, 'mp4', 8192);
  const supported = [[1024, 576], [1920, 1080], [2048, 1152], [3840, 2160]];
  assert.deepEqual(full.map(p => [p.width, p.height]), supported);
  assert.deepEqual(full.map(p => [p.config.width, p.config.height]), supported);
  assert.deepEqual((await videoExportPlans(native, 60)).map(longestSide), [1024, 1920]);
  assert.deepEqual((await videoExportPlans(getNativeExportDimensions(poster), 30)).map(longestSide), [1024, 1152]);
  assert.deepEqual((await videoExportPlans({ width: 35, height: 25 }, 30)).map(longestSide), [34]);
  assert.deepEqual(await videoExportPlans({ width: 1, height: 12 }, 30), []);
  assert.deepEqual((await videoExportPlans({ width: 2304, height: 4096 }, 30)).map(p => p.width), [576, 1080, 1152, 2160]);
  delete globalThis.VideoEncoder;
  delete globalThis.VideoFrame;
  assert.deepEqual(await videoExportPlans(native, 30), []);
  globalThis.MediaRecorder = { isTypeSupported: type => type === 'video/mp4' };
  globalThis.HTMLCanvasElement = class { captureStream() {} };
  assert.equal((await videoExportPlans(native, 30)).at(-1).mime, 'video/mp4');

  // Exercise the real PSD writer and parser with tiny portrait and landscape layers.
  globalThis.ImageData = class {
    constructor(width, height) {
      this.width = width;
      this.height = height;
      this.data = new Uint8ClampedArray(width * height * 4).fill(255);
    }
  };
  const photos = [{ width: 18, height: 32 }, { width: 32, height: 18 }];
  const size = documentSize(photos);
  assert.deepEqual(size, { width: 32, height: 32 });
  const children = photos.map(({ width, height }) => {
    const image = new ImageData(width, height);
    const canvas = { width, height, getContext: () => ({ getImageData: () => image }) };
    const film = buildFilmPsdLayers(canvas, canvas, .16);
    return offsetLayer(film, (size.width - width) / 2, (size.height - height) / 2);
  });
  const bytes = writePsdUint8Array({ ...size, children, imageData: new ImageData(size.width, size.height) });
  const reopened = readPsd(bytes, { skipCompositeImageData: true, skipLayerImageData: true, skipThumbnail: true });
  assert.equal(reopened.children.length, 2);
  for (const [i, group] of reopened.children.entries()) {
    assert.equal(group.children.length, 2);
    for (const { left, top, right, bottom } of group.children) {
      assert.deepEqual([left, top, right, bottom], i === 0 ? [7, 0, 25, 32] : [0, 7, 32, 25]);
    }
  }
  console.log('Export size, MP4 support and PSD film alignment checks passed.');
} finally {
  await vite.close();
}
