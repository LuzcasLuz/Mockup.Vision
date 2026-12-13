// Local regression checks, with no image generation or network requests.
import assert from 'node:assert/strict';
import { createServer } from 'vite';

const vite = await createServer({
  configFile: false,
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
try {
  const load = name => vite.ssrLoadModule('/src/engine/' + name + '.ts');
  const { safeFileName } = await load('fileName');
  const title = 'Exposição São Paulo — revisão 12';
  assert.equal(safeFileName(title.normalize('NFD') + '.mckp'), title);
  assert.equal(safeFileName('展示会 2026.mockup.png'), '展示会 2026');
  assert.equal(safeFileName('A/B:C'), 'A-B-C');
  assert.equal(safeFileName('...'), 'mockup');
  assert.equal(safeFileName('CON'), '_CON');
  const long = safeFileName('🚲'.repeat(80));
  assert.ok(Buffer.byteLength(long) <= 200 && !long.includes('�'));

  const { checkProjectSize, recoveryParts } = await load('projectLimits');
  const { exportMockupProject, importMockupProject, isMockupArchiveFile, ProjectRecoveryRequired } = await load('mockupArchive');
  for (const extension of ['.mckp', '.MCKUP', '.mockup', '.mckp.png', '.mckup.png']) {
    const name = title + extension;
    assert.equal(await isMockupArchiveFile(new File([], name)), true);
    assert.equal(safeFileName(name), title);
  }
  assert.equal(await isMockupArchiveFile(new File([], 'photo.png')), false);
  checkProjectSize(100);
  assert.throws(() => checkProjectSize(101), /100 images/);
  await assert.rejects(exportMockupProject({ scenes: Array(101) }, { includeArtwork: true }), /100 images/);
  assert.deepEqual(recoveryParts(101).map(p => [p.start, p.end]), [[0,100],[100,101]]);
  assert.equal(recoveryParts(200).length, 2);
  const { wasmEngine } = await load('wasm/client');
  const json = value => Buffer.from(JSON.stringify(value));
  const images = Array.from({length: 101}, (_, i) => ({ file: 'images/' + i + '.mockup' }));
  const original = new Map([['project.json', json({ version: 2, images, activeSceneId: 'image-0' })]]);
  images.forEach(({ file }, i) => original.set(file, Uint8Array.of(i)));
  // Stand in only for ZIP decoding. The project and scene readers are the real implementations.
  wasmEngine.parseMockupZip = async bytes => {
    if (!bytes.length) return original;
    return new Map([
      ['manifest.json', json({ id: 'image-' + bytes[0], name: title, layersMime: {} })],
      ['scene.json', json({ surfaces: [], compositing: {} })],
      ['layers/master.bin', bytes], ['layers/white_plate.bin', bytes], ['layers/mask.png', bytes],
    ]);
  };
  const legacy = new Blob();
  await assert.rejects(importMockupProject(legacy), ProjectRecoveryRequired);
  const first = await importMockupProject(legacy, 0);
  const last = await importMockupProject(legacy, 1);
  assert.equal(first.scenes.length, 100);
  assert.equal(last.scenes.length, 1);
  assert.equal(last.activeSceneId, 'image-100');
  assert.equal(last.scenes[0].name, title + ' (part 2)');
  await assert.rejects(importMockupProject(legacy, 2), /unavailable/);

  const { processBatch, createBatchProgress } = await load('imageBatch');
  // Block each phase independently. Every item must start without waiting for
  // its siblings, including the last item of a full-size project.
  const inputs = Array.from({ length: 100 }, (_, i) => i);
  const preparing = [], processing = [];
  const parallel = processBatch({
    inputs, active: () => true,
    prepare: n => new Promise(resolve => preparing.push(() => resolve(n))),
    process: n => new Promise(resolve => processing.push(() => resolve(n))),
    decide: async () => assert.fail(), release: () => assert.fail(),
  });
  assert.equal(preparing.length, inputs.length);
  preparing.reverse().forEach(start => start());
  await Promise.resolve();
  assert.equal(processing.length, inputs.length);
  processing.forEach(finish => finish());
  assert.deepEqual(await parallel, inputs);

  const progress = createBatchProgress(3, '8K');
  assert.equal(progress(2, { percent: 60, label: 'Mapping' }).percent, 20);
  assert.equal(progress(0, { percent: 30, label: 'Mapping' }).percent, 30);
  assert.equal(progress(2, { percent: 10, label: 'Retrying' }).percent, 30);
  assert.equal(progress(1, { percent: 100, label: 'Ready' }).detail, '1 of 3 ready · 8K');
  assert.equal(progress(0).detail, '1 of 3 ready · 1 skipped · 8K');
  assert.equal(progress(2, { percent: 100, label: 'Ready' }).percent, 99);

  for (const choice of ['retry', 'skip', 'open', 'cancel']) {
    const prepared = [], processed = [], released = [];
    let failed = false;
    const result = await processBatch({
      inputs: [1, 2, 3], active: () => true,
      prepare: async n => { prepared.push(n); return n; },
      process: async n => {
        processed.push(n);
        if (n === 2 && !failed) { failed = true; throw new Error('Try later'); }
        return n;
      },
      decide: async (issue, master) => {
        assert.equal(master, 2);
        assert.deepEqual(issue, { index: 1, total: 3, completed: 2, canSkip: false, message: 'Try later' });
        return choice;
      },
      release: value => released.push(value),
    });
    assert.deepEqual(prepared, [1, 2, 3]);
    if (choice === 'retry') assert.deepEqual(processed, [1, 2, 3, 2]);
    assert.deepEqual(result, {retry:[1,2,3], skip:[1,3], open:[1,3], cancel:[]}[choice]);
    assert.deepEqual(released, choice === 'cancel' ? [1, 3] : []);
  }
  const issues = [], skipped = [];
  let attempts = 0;
  const recovered = await processBatch({
    inputs: [0, 1, 2, 3], active: () => true,
    prepare: async n => {
      if (n === 2 && !attempts++) throw new Error('Prepare failed');
      return n;
    },
    process: async n => { if (n === 0) throw new Error('Process failed'); return n; },
    decide: async ({ index, completed, canSkip }, master) => {
      assert.equal(master, index === 0 ? 0 : undefined);
      issues.push([index, completed, canSkip]);
      return canSkip ? 'skip' : 'retry';
    },
    onSkip: index => skipped.push(index), release: () => assert.fail(),
  });
  assert.deepEqual(issues, [[0, 2, true], [2, 2, false]]);
  assert.deepEqual(skipped, [0]);
  assert.deepEqual(recovered, [1, 2, 3]);

  let active = true;
  const released = [];
  const results = await processBatch({
    inputs: [1, 2], active: () => active,
    prepare: async n => n,
    process: async n => { if (n === 2) active = false; return n; },
    decide: async () => assert.fail(), release: n => released.push(n),
  });
  assert.deepEqual(results, []);
  assert.deepEqual(released, [1,2]);
  console.log('Project recovery, filenames, parallel batches, progress, retry, skip, partial open and cancellation passed.');
} finally {
  await vite.close();
}
