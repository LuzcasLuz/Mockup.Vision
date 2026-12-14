// Local regression checks, with no image generation or network requests.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'vite';

const vite = await createServer({
  configFile: false,
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
try {
  const load = name => vite.ssrLoadModule('/src/engine/' + name + '.ts');
  {
    const { inspectionLayers, layerPixels } = await load('layers');
    const pixels = (...rgba) => layerPixels(Uint8Array.from(rgba));
    assert.equal(pixels(255, 255, 255, 0), 'transparent');
    assert.equal(pixels(0, 0, 0, 255), 'black');
    assert.equal(pixels(255, 255, 255, 255), 'white');
    assert.equal(pixels(0, 0, 0, 255, 0, 1, 0, 255), 'content');
    assert.equal(pixels(128, 128, 255, 255), 'content');
    const entries = inspectionLayers({ layers: {}, compositing: {} });
    assert.deepEqual(entries.filter(l => l.neutral === 'black').map(l => l.title), ['Glare', 'Occlusions', 'Black plate']);
    assert.deepEqual(entries.filter(l => l.neutral === 'white').map(l => l.title), ['Shadows', 'White plate']);
  }
  const { LOAD_FILE_ACCEPT, safeFileName } = await load('fileName');
  assert.equal(LOAD_FILE_ACCEPT, '.mckp,image/*');
  const title = 'Exposição São Paulo — revisão 12';
  assert.equal(safeFileName(title.normalize('NFD') + '.mckp'), title);
  assert.equal(safeFileName('展示会 2026.MCKP.mckp'), '展示会 2026');
  assert.equal(safeFileName('A/B:C'), 'A-B-C');
  assert.equal(safeFileName('...'), 'mockup');
  assert.equal(safeFileName('CON'), '_CON');
  const long = safeFileName('🚲'.repeat(80));
  assert.ok(Buffer.byteLength(long) <= 200 && !long.includes('�'));

  const { checkProjectSize, recoveryParts } = await load('projectLimits');
  const { exportMockupProject, importMockupProject, isMockupArchiveFile, ProjectRecoveryRequired } = await load('mockupArchive');
  for (const extension of ['.mckp', '.MCKP']) {
    const name = title + extension;
    assert.equal(isMockupArchiveFile(new File([], name)), true);
    assert.equal(safeFileName(name), title);
  }
  const sample = readFileSync('public/examples/posters.mckp');
  for (const extension of ['.mockup', '.MCKUP', '.mckp.png', '.mckup.png', '.mockup.png', '.png', '.zip', '']) {
    const renamed = new File([sample], title + extension);
    assert.equal(isMockupArchiveFile(renamed), false, renamed.name);
    await assert.rejects(importMockupProject(renamed), /\.mckp/);
  }
  checkProjectSize(100);
  assert.throws(() => checkProjectSize(101), /100 images/);
  await assert.rejects(exportMockupProject({ scenes: Array(101) }, { includeArtwork: true }), /100 images/);
  assert.deepEqual(recoveryParts(101).map(p => [p.start, p.end]), [[0,100],[100,101]]);
  assert.equal(recoveryParts(200).length, 2);
  const { wasmEngine } = await load('wasm/client');
  const json = value => Buffer.from(JSON.stringify(value));
  const images = Array.from({length: 101}, (_, i) => ({ file: 'images/' + i + '.mckp' }));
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

  const { advanceCounter, progressPhrases, progressLines } = await vite.ssrLoadModule('/src/components/views/progressFeedback.ts');
  assert.deepEqual(progressLines('Recreating the photo'), ['Recreating', 'the photo']);
  assert.deepEqual(progressLines('Creating 16 previews'), ['Creating', '16 previews']);
  assert.deepEqual(progressLines('16 previews ready'), ['16 previews', 'ready']);
  assert.deepEqual(progressLines('Ready'), ['Ready']);
  const { stageMessages, mapMessages, MESSAGE_SECONDS } = await vite.ssrLoadModule('/src/components/views/progressMessages.ts');
  const labels = progressPhrases('Identifying surfaces');
  assert.equal(labels[0], 'Identifying surfaces');
  assert.ok(new Set(labels).size >= 4);
  assert.deepEqual(progressPhrases('Building\nfine detail'), progressPhrases('Building fine detail'));
  assert.deepEqual(progressPhrases('New phase'), ['New phase']);
  const { subjectFromText, subjectFromAnalysis } = await load('progressSubject');
  for (const [brief, expected] of [
    ['uma caixa de papelão para celular', 'box'], ['álbum cover', 'record'],
    ['rótulo de vidro', 'label'], ['can you show a t-shirt?', 'shirt'],
    ['lata de refrigerante', 'can'], ['capa de livro', 'book'], ['TOTE_bag.png', 'tote'],
    ['cartão de visita', 'card'], ['copo de café', 'cup'], ['bottle label', 'bottle'],
    ['uma composição abstrata', undefined], ['showcase', undefined],
  ]) assert.equal(subjectFromText(brief), expected, brief);
  assert.equal(subjectFromAnalysis({placements:[{product:'tablet'}]}, 'box'), 'tablet');
  assert.equal(subjectFromAnalysis({placements:[{product:'phone'}, {product:'box'}]}), 'collection');
  assert.equal(subjectFromAnalysis({material:'fabric'}, 'shirt'), 'shirt');
  assert.equal(subjectFromAnalysis({material:'glass_screen'}), 'screen');
  for (const phase of ['Creating multiple previews', 'Identifying surfaces', 'Creating print mask', 'Preparing maps']) {
    const phrases = progressPhrases(phase, subjectFromText('PRIVATE_TEXT caneca'));
    assert.match(phrases[0], /mug|wrap/);
    assert.ok(phrases.length >= 3 && !phrases.join(' ').includes('PRIVATE_TEXT'));
    assert.notDeepEqual(phrases, progressPhrases(phase, 'box'));
  }
  for (const phase of Object.keys(stageMessages)) {
    for (const subject of [undefined, 'phone', 'tote', 'book', 'collection', subjectFromText('PRIVATE_TEXT caneca')]) {
      const settings = { hasReferences: true, variationStrength: 0.9, aspectRatio: '16:9', targetResolution: '8K' };
      const original = progressPhrases(phase, subject, settings);
      const shuffled = progressPhrases(phase, subject, settings, () => 0);
      assert.deepEqual(shuffled[0], original[0], 'Start with the current phase');
      assert.deepEqual(shuffled.toSorted(), original.toSorted());
      assert.equal(new Set(shuffled).size, shuffled.length, phase);
      assert.ok(shuffled.every(title => typeof title === 'string' && title.trim() && !title.includes('PRIVATE_TEXT')));
      for (const title of shuffled) {
        const lines = progressLines(title);
        assert.equal(lines.length, title.includes(' ') ? 2 : 1);
        assert.equal(lines.join(' '), title);
      }
    }
  }
  for (const messages of Object.values(mapMessages)) {
    assert.ok(messages.length * MESSAGE_SECONDS >= 120, 'Cover a full map request without repeating');
  }
  const previewCopy = options => progressPhrases('Creating multiple previews', 'phone', options).join(' ');
  assert.match(previewCopy({ hasReferences: true, aspectRatio: '9:16' }), /references.*9:16/i);
  assert.doesNotMatch(previewCopy({}), /references|9:16/i);
  assert.match(previewCopy({ variationStrength: 0.33 }), /making small moves/i);
  assert.match(previewCopy({ variationStrength: 0.34 }), /exploring angles/i);
  assert.match(previewCopy({ variationStrength: 0.67 }), /trying bolder takes/i);
  assert.match(progressPhrases('Creating print mask', 'mug')[0], /wrap/);
  assert.match(progressPhrases('Creating print mask', 'phone')[0], /screen/);
  assert.match(progressPhrases('Building\nfine detail', 'box', { targetResolution: '8K' })[1], /8K/);
  assert.deepEqual(progressPhrases('Ready'), ['Ready']);
  const mixed = createBatchProgress(2, '4K');
  mixed(0, { label: 'Separating surfaces', subject: 'box', percent: 35 });
  assert.equal(mixed(1, { label: 'Preparing maps', subject: 'tablet', percent: 60 }).subject, 'box');
  assert.equal(mixed(0, { label: 'Ready', percent: 100 }).subject, 'tablet');
  let estimate = 22;
  const readings = [];
  for (let i = 0; i < 120; i++) {
    estimate = advanceCounter(estimate, 22, .25);
    if (i % 20 === 19) readings.push(Math.round(estimate));
  }
  assert.equal(new Set(readings).size, readings.length, 'Long waits should visibly advance');
  assert.equal(advanceCounter(estimate, 10, 1), estimate, 'A retry cannot rewind the counter');
  assert.ok(advanceCounter(estimate, 80, .1) - estimate < 3, 'Smooth jumps between milestones');
  assert.ok(advanceCounter(22, 22, 3600) <= 40);
  assert.equal(advanceCounter(97, 97, 3600), 98, 'Keep the final stretch for real completion');
  assert.equal(advanceCounter(99, 99, 3600), 99);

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
