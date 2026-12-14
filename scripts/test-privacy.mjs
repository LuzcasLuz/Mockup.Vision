// Exercise real serialization with random sentinels, never user content.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'vite';
import { encodeZip } from './zip.mjs';

const vite = await createServer({
  configFile: false,
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
try {
  const load = name => vite.ssrLoadModule('/src/engine/' + name + '.ts');
  const { cleanSession, readProjectJson } = await load('privacy');
  const { exportMockupArchive, exportMockupProject, importMockupProject, scrubLegacyArchive } = await load('mockupArchive');
  const { wasmEngine } = await load('wasm/client');
  const marker = randomUUID();
  const sensitive = { ['source' + 'Prompt']: marker, prompt: marker, apiKey: marker };
  const safe = data => assert.ok(!Buffer.from(data).includes(marker), 'Private marker leaked');
  const media = new Blob(['pixels'], { type: 'image/png' });
  const shared = { ...sensitive, pixels: media };
  const before = { ...sensitive, scenes: [shared, shared], tiles: [shared] };
  const after = cleanSession(before);
  safe(JSON.stringify(after));
  assert.equal(after.scenes[0], after.tiles[0]);
  assert.equal(after.tiles[0].pixels, media);
  assert.equal(before.prompt, marker);
  assert.throws(() => readProjectJson('{' + marker), e => !e.message.includes(marker));

  // Only decoding and graphics are stubbed. Inspect all bytes in the nested, store-only ZIP.
  const entries = [
    { name: 'manifest.json', data: Buffer.from(JSON.stringify({ ...sensitive, name: 'Demo', id: 'demo', layersMime: {} })) },
    { name: 'scene.json', data: Buffer.from(JSON.stringify({ surfaces: [], crop: sensitive, compositing: sensitive })) },
    ...['layers/master.bin', 'layers/white_plate.bin', 'layers/mask.png'].map(name => ({ name, data: Uint8Array.of(1) })),
  ];
  wasmEngine.parseMockupZip = async () => new Map(entries.map(e => [e.name, e.data]));
  wasmEngine.encodeMockupZip = async list => Uint8Array.from(encodeZip(list));
  const legacy = new Blob(['preview', encodeZip(entries)]);
  const migrated = await scrubLegacyArchive(legacy);
  safe(await migrated.arrayBuffer());
  assert.equal(await migrated.slice(0, 7).text(), 'preview');
  const project = await importMockupProject(legacy);
  safe(JSON.stringify(project));
  const decoded = [];
  globalThis.createImageBitmap = async blob => {
    decoded.push(blob);
    return { width: 2, height: 2, close() {} };
  };
  globalThis.OffscreenCanvas = class {
    getContext() { return { drawImage() {} }; }
    async convertToBlob() { return media; }
  };
  Object.assign(project.scenes[0], sensitive);
  project.scenes[0].surfaces = [{ label: '01', extra: sensitive, elements: [
    { media: { name: marker, kind: 'image', blob: new Blob([marker], { type: 'image/png' }) } },
  ] }];
  const progress = [];
  const exported = await exportMockupProject(project, { includeArtwork: true, onProgress: p => progress.push(p) });
  assert.equal(exported.filename, 'Demo.mckp');
  safe(await exported.blob.arrayBuffer());
  assert.ok(progress.some(p => p > 0 && p < 50), 'Single-photo progress must start before packaging');
  assert.equal(progress.at(-1), 100);
  assert.deepEqual(progress, [...progress].sort((a, b) => a - b));
  assert.equal(decoded.length, 2, 'One decode for the photo with both previews and one for the artwork');
  decoded.length = 0;
  const pair = [project.scenes[0], { ...project.scenes[0], id: 'second' }];
  const sharedExport = await exportMockupProject({ ...project, scenes: pair }, { includeArtwork: true });
  const archive = Buffer.from(await sharedExport.blob.arrayBuffer());
  safe(archive);
  assert.ok(archive.includes('"file":"images/1.mckp"') && archive.includes('"file":"images/2.mckp"'));
  assert.equal(decoded.length, 3, 'Two photos should share one sanitized copy of the artwork');
  const single = await exportMockupArchive(pair[0], { includeArtwork: false, name: 'Demo.MCKP' });
  assert.equal(single.filename, 'Demo.mckp');
  const { examples } = await vite.ssrLoadModule('/src/examples.ts');
  const assets = examples.flatMap(({ id }) => [id + '.mckp', id + '.webp']);
  assert.deepEqual(readdirSync('public/examples').sort(), assets.sort(), 'Only bundled projects and their thumbnails belong in public/examples');
  for (const { id } of examples) {
    const bytes = readFileSync('public/examples/' + id + '.mckp');
    assert.ok(!/["'](?:\w*prompt|apiKey)["']\s*:/i.test(bytes.toString('latin1')));
  }
  const { requestAiConsent, useAiConsent, forgetAiConsent } = await vite.ssrLoadModule('/src/store/useAiConsent.ts');
  const first = requestAiConsent();
  const dismiss = useAiConsent.getState().decide;
  assert.equal(await requestAiConsent(), false, 'duplicate requests must not proceed');
  dismiss(false);
  assert.equal(await first, false);
  const next = requestAiConsent();
  dismiss(true);
  assert.ok(useAiConsent.getState().decide, 'a stale button cannot accept a new notice');
  useAiConsent.getState().decide(true);
  assert.equal(await next, true);
  assert.equal(await requestAiConsent(), true);
  forgetAiConsent();
  const reset = requestAiConsent();
  useAiConsent.getState().decide(false);
  assert.equal(await reset, false);
  console.log('AI consent, cancellation and reset passed.');
  console.log('Legacy import, local recovery, nested project export and sample privacy passed.');
} finally {
  await vite.close();
}
