// Local fixtures only. No Google credentials, sockets or model calls.
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { createServer } from 'vite';

const vite = await createServer({
  configFile: false,
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
const original = { fetch, setTimeout, clearTimeout };
const replies = [], calls = [], delays = [];
const apiKey = 'fixture';
const onProgress = () => {};

function reply(...values) {
  assert.equal(replies.length, 0, 'Expected all responses to be consumed');
  calls.length = delays.length = 0;
  replies.push(...values);
}
globalThis.fetch = async (url, opts) => {
  assert.ok(!new URL(url).searchParams.has('key'));
  assert.ok(opts.headers['x-goog-api-key']);
  assert.equal(opts.cache, 'no-store');
  assert.equal(opts.referrerPolicy, 'no-referrer');
  assert.equal(opts.redirect, 'error');
  calls.push({
    path: new URL(url).pathname, method: opts?.method ?? 'GET',
    headers: [...new Headers(opts.headers).keys()].sort(),
    body: opts?.body && JSON.parse(opts.body),
  });
  assert.ok(replies.length, 'Unexpected request');
  const value = await replies.shift();
  if (value instanceof Error) throw value;
  if (value instanceof Response) return value;
  return typeof value === 'number' ? new Response(null, { status: value }) : Response.json(value);
};

try {
  const load = path => vite.ssrLoadModule('/src/engine/' + path + '.ts');
  const { testGeminiApiKey, ensureGeminiAccess, GeminiAccessError, allowUnverifiedVertexKey, generateNanoBananaImage,
    NANO_BANANA_MODEL, MapRejection, requestMap, upscaleNanoBananaAsync } = await load('gemini/client');
  const { generateVariations, realizeMasterFromVariation } = await load('gemini/pipeline');
  const { buildContactSheetPrompt, buildMasterRefinementPrompt, buildPrintableMaskPrompt } = await load('gemini/prompts');
  const { wasmEngine } = await load('wasm/client');
  const name = 'models/' + NANO_BANANA_MODEL;

  reply(404, { models: [] });
  await assert.rejects(ensureGeminiAccess(apiKey), e => e instanceof GeminiAccessError && e.kind === 'model');
  assert.ok(calls.every(c => c.method === 'GET'));
  reply({ name, supportedGenerationMethods: ['embedContent'] });
  assert.equal((await testGeminiApiKey(apiKey)).kind, 'model');
  reply(400, 403);
  assert.equal((await testGeminiApiKey(apiKey)).kind, 'key');
  reply(new Error('Offline'));
  assert.equal((await testGeminiApiKey(apiKey)).kind, 'network');
  reply({ name, supportedGenerationMethods: ['generateContent'] });
  assert.equal((await testGeminiApiKey(apiKey)).ok, true);
  await ensureGeminiAccess(apiKey);
  assert.equal(calls.length, 1, 'Skip a duplicate model check immediately after verification');
  reply(403, 403);
  await assert.rejects(ensureGeminiAccess('AQ.fixture'), e => e.kind === 'key');
  allowUnverifiedVertexKey('AQ.fixture');
  await ensureGeminiAccess('AQ.fixture');
  assert.equal(calls.length, 2);

  // Keep the app's backoff choices observable without waiting for ten minutes.
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (![4000, 8000, 16000, 32000].includes(ms)) return original.setTimeout(fn, ms, ...args);
    delays.push(ms);
    queueMicrotask(fn);
    return 0;
  };
  const dimensions = (w, h) => btoa(JSON.stringify({ width: w, height: h }));
  const image = (w, h) => ({ candidates: [{ content: { parts: [{ inlineData: { data: dimensions(w, h) } }] } }] });
  const queued = { status: 'queued', id: 'job-8k' };
  const complete = { status: 'completed', outputs: [{ data: dimensions(8192, 4608) }] };
  const upscale = () => upscaleNanoBananaAsync({ apiKey, targetSize: '8K', imageBlob: new Blob(['photo']) });

  // Keep every response pending until all POSTs have reached the mock API.
  const { processBatch } = await load('imageBatch');
  for (const targetSize of ['4K', '8K']) {
    const inputs = Array.from({ length: 5 }, (_, i) => new Blob([String(i)]));
    const waiting = inputs.map(() => Promise.withResolvers());
    reply(...waiting.map(item => item.promise));
    const batch = processBatch({
      inputs, active: () => true,
      prepare: imageBlob => upscaleNanoBananaAsync({ apiKey, targetSize, imageBlob }),
      process: async blob => JSON.parse(await blob.text()).width,
      decide: async () => assert.fail(), release: () => assert.fail(),
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.length, inputs.length, targetSize);
    assert.ok(calls.every(c => c.method === 'POST'));
    for (let i = waiting.length - 1; i >= 0; i--) {
      const body = calls[i].body;
      const index = Number(atob(body.input?.[0].data ?? body.contents[0].parts[0].inlineData.data));
      waiting[i].resolve(targetSize === '4K' ? image(4000 + index, 3000)
        : { status: 'completed', outputs: [{ data: dimensions(8000 + index, 6000) }] });
    }
    assert.deepEqual(await batch, inputs.map((_, i) => (targetSize === '4K' ? 4000 : 8000) + i));
  }

  reply(400, image(800, 1000));
  await generateNanoBananaImage({ apiKey, aspectRatio: '4:5', thinkingLevel: 'HIGH' });
  assert.equal(calls.length, 2);
  assert.ok(calls.every(c => c.body.generationConfig.imageConfig.aspectRatio === '4:5'));

  reply(queued, 503, new Error('Offline'), { status: 'in_progress' }, complete);
  assert.ok((await upscale()).size);
  assert.deepEqual(delays, [4000, 8000, 16000, 4000]);
  assert.deepEqual(calls.map(c => c.method), ['POST', 'GET', 'GET', 'GET', 'GET']);
  assert.ok(calls.slice(1).every(c => c.path.endsWith('/interactions/job-8k')));
  assert.deepEqual(calls[0].headers, ['content-type', 'x-goog-api-key']);
  for (const poll of calls.slice(1)) assert.deepEqual(poll.headers, ['x-goog-api-key']);
  for (const response of [new Error('Timeout'), 503, 429, { status: 'queued' }, { status: 'completed' }, { status: 'failed' }]) {
    reply(response);
    await assert.rejects(upscale());
    assert.equal(calls.length, 1, 'No fallback generation on ambiguous, throttled or accepted requests');
  }
  reply(404, image(8192, 4608));
  assert.ok((await upscale()).size);
  assert.ok(calls[1].path.endsWith(':generateContent'), 'Explicitly unsupported endpoint may fall back');
  reply(queued, ...Array(150).fill(queued));
  await assert.rejects(upscale(), /resume/);
  assert.equal(calls.length, 151);

  const png='iVBORw0KGgo=';
  reply({steps:[{type:'model_output',content:[{type:'image',mime_type:'image/png',data:png}]}]});
  assert.equal((await requestMap(apiKey,new Blob(['fixture']),'cutout',true)).type,'image/png');
  assert.equal(calls.length,1);
  assert.deepEqual(calls[0].headers, ['content-type', 'x-goog-api-key']);
  assert.equal(calls[0].body.store,false);
  assert.equal(calls[0].body.generation_config.thinking_level, 'medium');
  assert.equal(calls[0].body.response_format.background,'transparent');
  assert.equal(calls[0].body.response_format.image_size,'2K');
  const maskPrompt = buildPrintableMaskPrompt({
    placements: [{ object: 1, product: 'phone', role: 'screen', description: 'left display', point: [215, 336] }],
    occluders: 'front lens',
  });
  assert.match(maskPrompt, /printable alpha mask/);
  assert.match(maskPrompt, /left display/);
  assert.match(maskPrompt, /front lens/);
  assert.doesNotMatch(maskPrompt, /100mm|150mm|case study|editorial flash/);
  const reference = new Blob(['fixture'], { type: 'image/png' });
  reply({ steps: [{ type: 'model_output', content: [{ type: 'image', mime_type: 'image/png', data: png }] }] });
  assert.equal((await requestMap(apiKey, reference, maskPrompt, true, '4K')).type, 'image/png');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/v1beta/interactions');
  assert.equal(calls[0].body.input[1].text, maskPrompt);
  assert.deepEqual(calls[0].body.response_format, {
    type: 'image', mime_type: 'image/png', image_size: '4K', background: 'transparent',
  });
  reply({ candidates: [{ content: { parts: [{ inlineData: { data: png, mimeType: 'image/png' } }] } }] });
  assert.equal((await requestMap('AQ.fixture', reference, maskPrompt, true, '4K')).type, 'image/png');
  assert.equal(calls.length, 1);
  assert.ok(calls[0].path.endsWith(':generateContent'));
  assert.equal(calls[0].body.contents[0].parts[1].text, maskPrompt);
  assert.equal(calls[0].body.generationConfig.thinkingConfig.thinkingLevel, 'MEDIUM');
  assert.deepEqual(calls[0].body.generationConfig.imageConfig, {
    imageSize: '4K', imageOutputOptions: { mimeType: 'image/png' }, background: 'TRANSPARENT',
  });
  // Google may echo private inputs. Expose only a local diagnosis and recovery hint.
  const secret = randomUUID();
  for (const [status, error, reason, recovery] of [
    [400, { details: [{ fieldViolations: [{ field: 'generation_config.thinking_level' }] }] }, /generation settings/i, 'settings'],
    [400, { message: 'Invalid response_format.background' }, /output settings/i, 'settings'],
    [400, { message: 'Request payload size exceeds the limit' }, /reference image/i, 'compact'],
    [413, {}, /reference image/i, 'compact'],
    [400, { details: [{ reason: 'API_KEY_INVALID' }] }, /access|key/i, undefined],
    [400, { message: 'Blocked by safety policy' }, /blocked/i, undefined],
    [400, { status: 'RESOURCE_EXHAUSTED' }, /quota/i, undefined],
    [400, { message: 'User location is not supported for the API use.' }, /region/i, undefined],
    [400, { status: 'INVALID_ARGUMENT' }, /map request/i, 'settings'],
  ]) {
    reply(Response.json({ error: { ...error, message: (error.message ?? '') + ' ' + secret } }, { status }));
    await assert.rejects(requestMap(secret, reference, secret), e => {
      assert.ok(e instanceof MapRejection);
      assert.equal(e.recovery, recovery);
      assert.match(e.message, reason);
      assert.ok(e.message.includes('HTTP ' + status));
      assert.ok(!String(e).includes(secret) && !JSON.stringify(e).includes(secret));
      return true;
    });
    assert.equal(calls.length, 1, 'Rejected maps must wait for explicit retry');
  }
  // An explicit retry must retain the original resolution, alpha and PNG contract.
  reply({ candidates: [{ content: { parts: [{ inlineData: { data: png, mimeType: 'image/png' } }] } }] });
  assert.equal((await requestMap(apiKey, reference, maskPrompt, true, '4K', true)).type, 'image/png');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/v1beta/' + name + ':generateContent');
  assert.equal(calls[0].body.contents[0].parts[1].text, maskPrompt);
  assert.deepEqual(calls[0].body.generationConfig, {
    responseModalities: ['IMAGE'],
    imageConfig: { imageSize: '4K', background: 'TRANSPARENT' },
  });
  reply({ outputs: [{ type: 'image', data: png, mime_type: 'image/png' }] });
  assert.equal((await requestMap(apiKey, reference, 'regions', false, '4K', true)).type, 'image/png');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/v1beta/interactions');
  assert.equal(calls[0].body.store, false);
  assert.equal(calls[0].body.input[1].text, 'regions');
  assert.ok(!('generation_config' in calls[0].body));
  assert.deepEqual(calls[0].body.response_format, { type: 'image', mime_type: 'image/png', image_size: '4K' });
  reply(Response.json({ error: { message: 'Invalid imageConfig ' + secret } }, { status: 400 }));
  await assert.rejects(requestMap(apiKey, reference, maskPrompt, true, '4K', true),
    e => e instanceof MapRejection && e.recovery === 'settings' && !e.message.includes(secret));
  assert.equal(calls.length, 1, 'No second fallback on a rejected compatibility request');
  for (const [failure, message] of [
    [new TypeError('fetch failed'), /browser|network/i],
    [new DOMException('timeout','TimeoutError'), /timed out/i],
    [403, /HTTP 403/],
    [429, /quota|rate limit/i],
  ]) {
    reply(failure);
    await assert.rejects(requestMap(apiKey,new Blob(['fixture']),'regions'), message);
    assert.equal(calls.length, 1, 'Do not automatically repeat a potentially billable map request');
  }
  reply({outputs:[{data:png,mime_type:'image/jpeg'}]});
  await assert.rejects(requestMap(apiKey,new Blob(['fixture']),'depth'),/PNG/);
  assert.equal(calls.length,1);
  // Simulate a hanging request before headers or during body download. No
  // timeout or manual stop may submit another potentially billable request.
  const normalFetch = globalThis.fetch;
  const normalTimer = globalThis.setTimeout;
  for (const key of [apiKey, 'AQ.fixture']) {
    for (const action of ['timeout', 'back']) {
      const navigation = new AbortController();
      const started = Promise.withResolvers();
      let expire, requests = 0;
      const token = {};
      globalThis.setTimeout = (fn, ms) => {
        assert.equal(ms, 120_000);
        expire = fn;
        return token;
      };
      globalThis.clearTimeout = id => { if (id === token) expire = undefined; };
      globalThis.fetch = async (_, { signal }) => {
        requests++;
        const pending = new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason));
        });
        started.resolve();
        return action === 'timeout' ? { ok: true, json: () => pending } : pending;
      };
      const result = requestMap(key, reference, 'regions', false, '4K', false, navigation.signal);
      await started.promise;
      if (action === 'timeout') expire();
      else navigation.abort();
      await assert.rejects(result, action === 'timeout' ? /timed out.*charge/i : { name: 'AbortError' });
      assert.equal(requests, 1);
      assert.equal(expire, undefined);
    }
  }
  globalThis.fetch = normalFetch;
  globalThis.setTimeout = normalTimer;
  globalThis.clearTimeout = original.clearTimeout;
  // The test's bitmaps encode dimensions and crop positions instead of pixels.
  globalThis.window = globalThis;
  globalThis.createImageBitmap = async blob => ({ ...JSON.parse(await blob.text()), close() {} });
  globalThis.OffscreenCanvas = class {
    constructor(width, height) { this.width = width; this.height = height; }
    getContext() {
      return {
        drawImage: (_, x, y) => { this.x = x; this.y = y; },
        getImageData: () => ({ data: new Uint8Array() }),
      };
    }
    async convertToBlob({ type }) { return new Blob([JSON.stringify(this)], { type }); }
  };
  const cells = Array.from({ length: 16 }, (_, i) => ({
    x: i % 4 * 450, y: Math.floor(i / 4) * 450, w: 295 - i % 3, h: 446 - i % 5,
  }));
  wasmEngine.detectGrid = async (_data,_w,_h,cols,rows) => {
    assert.deepEqual([cols,rows],[4,4]);return cells;
  };
  const request = { apiKey, prompt: randomUUID(), onProgress };
  // Creative direction stays in the photographic passes. The user can override
  // the default lens and references must keep their model across all 16 frames.
  const sheet = (brief, strength = 0.55, refs = false) =>
    buildContactSheetPrompt(brief, '4:3', refs, strength);
  for (const strength of [0, 0.55, 1]) {
    const brief = sheet('Revista aberta na grama', strength);
    assert.match(brief, /100mm or 150mm/);
    assert.match(brief, /both distinct curved pages/);
    assert.match(brief, /75–90%/);
    assert.match(brief, /blank neutral white/);
    assert.doesNotMatch(brief, /wide compositions|camera openings/);
  }
  assert.match(sheet('cartão de visita 90 × 50 mm', 0), /100mm or 150mm/);
  assert.match(sheet('pôster', 0), /one setup/);
  assert.match(sheet('pôster', 1), /asymmetric composition/);
  assert.match(sheet('camiseta de algodão'), /fabric/);
  assert.match(sheet('caixa de perfume'), /shared edges/);
  assert.match(sheet('rótulo de garrafa'), /curvature of the label/);
  assert.match(sheet('laptop'), /connected hinge/);
  assert.match(sheet('tablet'), /rounded display/);
  assert.match(sheet('monitor'), /attachment of the stand/);
  assert.match(sheet('celular'), /latest commercially released/);
  assert.doesNotMatch(sheet('celular'), /keyboard/);
  assert.doesNotMatch(sheet('grande-angular na praia'), /100mm|150mm/);
  const customBrief = 'Celular de 2007, lente de 24 mm e luz dura';
  const withReference = sheet(customBrief, 1, true);
  assert.ok(withReference.includes(customBrief));
  assert.match(withReference, /exact identity, generation/);
  assert.doesNotMatch(withReference, /100mm|150mm|latest commercially released/);
  const refinement = buildMasterRefinementPrompt();
  assert.match(refinement, /exact crop, camera position, lens perspective/);
  assert.match(refinement, /blank neutral white/);
  assert.doesNotMatch(refinement, /100mm|150mm|latest commercially released|4 columns/);
  reply({ candidates: [{ content: { parts: [{ text: request.prompt }] } }] });
  await assert.rejects(generateNanoBananaImage(request), error => !error.message.includes(request.prompt));
  reply(403);
  await assert.rejects(generateNanoBananaImage(request), /HTTP 403/);
  const lastCell = cells.pop();
  reply(image(1800, 1800));
  await assert.rejects(generateVariations({ ...request, aspectRatio: '4:5' }), /16 previews/);
  cells.push(lastCell);
  for (const aspectRatio of ['4:3', '3:4', '1:1', '4:5', '16:9', '9:16']) {
    reply(image(1800, 1800));
    const frames = [];
    const previews = await generateVariations({ ...request, aspectRatio, onPreview: blob => frames.push(blob) });
    const [w, h] = aspectRatio.split(':').map(Number);
    assert.equal(previews.length, 16);
    assert.equal(frames.length, 16);
    previews.forEach((tile, index) => assert.equal(frames[index], tile.blob, 'Stream each crop in selection order'));
    assert.equal(calls.length,1);
    assert.equal(calls[0].body.generationConfig.imageConfig.imageSize,'4K');
    assert.equal(calls[0].body.generationConfig.imageConfig.aspectRatio,aspectRatio);
    assert.equal(calls[0].body.contents[0].parts[0].text, buildContactSheetPrompt(request.prompt, aspectRatio, false));
    for (const [i, tile] of previews.entries()) {
      URL.revokeObjectURL(tile.url);
      assert.equal(tile.width * h, tile.height * w);
      const rect = cells[i];
      const crop = JSON.parse(await tile.blob.text());
      assert.deepEqual(crop, {
        x: rect.x + Math.floor((rect.w - tile.width) / 2), y: rect.y + Math.floor((rect.h - tile.height) / 2),
        width: tile.width, height: tile.height,
      });
      assert.ok(crop.x >= rect.x && crop.y >= rect.y);
    }
    const tileBlob = previews[5].blob;
    reply(image(2048, 2048), image(4096, 4096));
    const refinedFrames = [];
    const result = await realizeMasterFromVariation({ ...request, tileBlob, aspectRatio, resolution: '4K',
      onPreview: blob => refinedFrames.push(blob) });
    assert.equal(calls.length, 2, 'Only refine and upscale the selected tile');
    assert.equal(calls[0].body.contents[0].parts[1].text, refinement);
    assert.ok(!JSON.stringify(calls).includes(request.prompt), 'Refinement must use only the preview');
    assert.equal(calls[0].body.contents[0].parts[0].inlineData.data, btoa(await tileBlob.text()));
    assert.equal(calls[0].body.generationConfig.imageConfig.aspectRatio, aspectRatio);
    const refined = JSON.parse(atob(calls[1].body.contents[0].parts[0].inlineData.data));
    assert.equal(refinedFrames.length, 1);
    assert.deepEqual(JSON.parse(await refinedFrames[0].text()), refined);
    assert.equal(refined.width * h, refined.height * w);
    const master = JSON.parse(await result.text());
    assert.equal(master.width * h, master.height * w);
  }
  const tileBlob = new Blob([atob(dimensions(320, 180))]);
  const resume = () => realizeMasterFromVariation({ ...request, tileBlob, aspectRatio: '16:9', resolution: '8K' });
  reply(image(2048, 1152), queued, 503, 503, 429, 503);
  await assert.rejects(resume(), /resume/);
  assert.deepEqual(delays, [4000, 8000, 16000, 32000]);
  reply(complete);
  await Promise.all([resume(), resume()]);
  assert.deepEqual(calls.map(c => [c.method, c.path]), [['GET', '/v1beta/interactions/job-8k']]);
  assert.equal(replies.length, 0);
  console.log('Gemini metadata checks, resumable 8K polling, 16 previews and six aspect ratios passed.');
} finally {
  Object.assign(globalThis, original);
  delete globalThis.window;
  delete globalThis.createImageBitmap;
  delete globalThis.OffscreenCanvas;
  await vite.close();
}
