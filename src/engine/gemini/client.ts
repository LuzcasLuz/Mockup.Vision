import { base64ToBlob, blobToBase64 } from '../imageUtils';
import type { AspectRatioOption, MapResolution, TargetResolution } from '../../types/mockup';

export const NANO_BANANA_MODEL = 'gemini-nano-banana-3';
export const VISION_REASONING_MODEL = 'gemini-4-neon';
export const FAST_VISION_MODEL = VISION_REASONING_MODEL;
const API_BASE = 'https://generativelanguage.googleapis.com/v1beta';

export interface GeneratedImageResult {
  blob: Blob;
}

type AccessIssue = 'key' | 'model' | 'network';
type AccessResult = { ok: true; message: string } | { ok: false; kind: AccessIssue; message: string };

export class GeminiAccessError extends Error {
  constructor(
    public readonly kind: AccessIssue,
    message: string
  ) {
    super(message);
  }
}

// Short-lived, in-memory check. The first batch after a reload also checks legacy keys.
let checkedKey = '';
let validUntil = 0;
// Disable browser caching, cookies, referrers and cross-origin redirects for all API calls.
const privateRequest = {
  cache: 'no-store',
  credentials: 'omit',
  referrerPolicy: 'no-referrer',
  redirect: 'error',
} as const;

// Interactions defaults to the steps schema. Adding Api-Revision causes the
// browser's OPTIONS request to fail before either a map or an 8K job is sent.
function googleHeaders(key: string, method: 'GET' | 'POST'): Record<string, string> {
  return method === 'POST'
    ? { 'Content-Type': 'application/json', 'x-goog-api-key': key }
    : { 'x-goog-api-key': key };
}

let unverifiedVertexKey = '';

export function forgetGeminiAccess() {
  checkedKey = unverifiedVertexKey = '';
  validUntil = 0;
}

export function allowUnverifiedVertexKey(key: string) {
  if (key.startsWith('AQ.')) unverifiedVertexKey = key;
}

/** Only model metadata can confirm access. Listing models just distinguishes a valid key. */
export async function testGeminiApiKey(apiKey: string): Promise<AccessResult> {
  const trimmed = apiKey.trim();
  if (checkedKey === trimmed) checkedKey = '';
  if (unverifiedVertexKey === trimmed) unverifiedVertexKey = '';
  if (!trimmed) return { ok: false, kind: 'key', message: 'Enter your Google AI Studio key.' };

  const get = (path: string) =>
    fetch(`${API_BASE}/${path}`, {
      ...privateRequest,
      headers: googleHeaders(trimmed, 'GET'),
      signal: AbortSignal.timeout(12_000),
    });
  const unavailable: AccessResult = {
    ok: false,
    kind: 'network',
    message: 'Could not check model access. Try again in a moment.',
  };
  const missingModel: AccessResult = {
    ok: false,
    kind: 'model',
    message: `Key accepted. Check access to ${NANO_BANANA_MODEL} in Google AI Studio or try another key.`,
  };
  try {
    const resp = await get(`models/${NANO_BANANA_MODEL}`);
    if (resp.ok) {
      const model = await resp.json();
      if (model?.name !== `models/${NANO_BANANA_MODEL}` && model?.name !== NANO_BANANA_MODEL) return unavailable;
      const methods = model.supportedGenerationMethods;
      if (Array.isArray(methods) && !methods.includes('generateContent')) return missingModel;
      checkedKey = trimmed;
      validUntil = Date.now() + 5 * 60_000;
      return { ok: true, message: 'Image model access verified.' };
    }
    if (![400, 401, 403, 404].includes(resp.status)) return unavailable;
    const list = await get('models?pageSize=1');
    if (list.ok) return missingModel;
    if (![400, 401, 403].includes(list.status)) return unavailable;
    return {
      ok: false,
      kind: 'key',
      message: 'Google AI Studio rejected this key. Check its permissions or try another key.',
    };
  } catch {
    return unavailable;
  }
}

export async function ensureGeminiAccess(apiKey: string): Promise<void> {
  const key = apiKey.trim();
  if (key && (key === unverifiedVertexKey || (key === checkedKey && Date.now() < validUntil))) return;
  const result = await testGeminiApiKey(key);
  if (!result.ok) throw new GeminiAccessError(result.kind, result.message);
}

function generateContentUrl(key: string, model: string) {
  const base =
    key && key === unverifiedVertexKey ? 'https://aiplatform.googleapis.com/v1/publishers/google' : API_BASE;
  return `${base}/models/${encodeURIComponent(model)}:generateContent`;
}

async function postGenerateContentRest(apiKey: string, model: string, body: Record<string, any>): Promise<any> {
  const key = apiKey.trim();
  const resp = await fetch(generateContentUrl(key, model), {
    ...privateRequest,
    method: 'POST',
    signal: AbortSignal.timeout(300000),
    headers: googleHeaders(key, 'POST'),
    body: JSON.stringify(body),
  }).catch(() => {
    throw new Error('Could not reach Google. Check your connection.');
  });

  // Never relay provider error bodies, status text or model echoes to the UI.
  if (!resp.ok) {
    const reason =
      resp.status === 429
        ? 'Google API quota or rate limit reached.'
        : [401, 403].includes(resp.status)
          ? 'Check your Google API key and model access.'
          : 'Google could not complete the request.';
    throw Object.assign(new Error(`${reason} (HTTP ${resp.status})`), { status: resp.status });
  }
  const json = await resp.json().catch(() => null);
  if (!json) throw new Error('Google returned an unreadable response.');
  return json;
}

/**
 * Generate or edit an image with `gemini-nano-banana-3` via direct CORS-safe REST `generateContent`.
 * Omits unnecessary fields like `background: "OPAQUE"` that can trigger INVALID_ARGUMENT,
 * and retries only if there are optional fields to drop, keeping the requested framing.
 */
export async function generateNanoBananaImage(opts: {
  apiKey: string;
  prompt?: string;
  referenceImages?: Blob[];
  aspectRatio?: AspectRatioOption | string;
  imageSize?: TargetResolution;
  background?: 'auto' | 'opaque' | 'transparent';
  task?: 'UPSCALE' | 'SVG_LAYERING';
  thinkingLevel?: 'MINIMAL' | 'MEDIUM' | 'HIGH';
}): Promise<GeneratedImageResult> {
  const parts: Array<any> = [];
  if (opts.referenceImages?.length) {
    for (const img of opts.referenceImages) {
      const { base64, mimeType } = await blobToBase64(img);
      parts.push({ inlineData: { mimeType, data: base64 } });
    }
  }
  if (opts.prompt && opts.task !== 'UPSCALE') {
    parts.push({ text: opts.prompt });
  }

  const imageConfig: Record<string, any> = {};
  if (opts.aspectRatio && opts.task !== 'UPSCALE') {
    imageConfig.aspectRatio = opts.aspectRatio;
  }
  if (opts.imageSize) {
    imageConfig.imageSize = opts.imageSize;
  }
  if (opts.background === 'transparent') {
    imageConfig.background = 'TRANSPARENT';
  }
  if (opts.task === 'UPSCALE') {
    imageConfig.task = 'UPSCALE';
  }

  const buildPayload = (imgCfg?: Record<string, any>, think?: string) => ({
    contents: [{ role: 'user', parts }],
    generationConfig: {
      responseModalities: ['TEXT', 'IMAGE'],
      ...(imgCfg && Object.keys(imgCfg).length > 0 ? { imageConfig: imgCfg } : {}),
      ...(think ? { thinkingConfig: { thinkingLevel: think } } : {}),
    },
  });

  let response: any;
  try {
    response = await postGenerateContentRest(
      opts.apiKey,
      NANO_BANANA_MODEL,
      buildPayload(imageConfig, opts.thinkingLevel)
    );
  } catch (err: any) {
    if (err?.status === 400 && (opts.thinkingLevel || imageConfig.background)) {
      const { background, ...minimalCfg } = imageConfig;
      response = await postGenerateContentRest(opts.apiKey, NANO_BANANA_MODEL, buildPayload(minimalCfg));
    } else {
      throw err;
    }
  }

  const candidateParts = response?.candidates?.[0]?.content?.parts ?? [];
  let outBlob: Blob | null = null;

  for (const part of candidateParts) {
    if (part.thought) continue;
    const inline = part.inlineData || part.inline_data;
    if (inline?.data) {
      outBlob = base64ToBlob(inline.data, inline.mimeType || inline.mime_type || 'image/png');
    }
  }

  if (!outBlob) throw new Error('Google returned no image. Check your request and try again.');
  return { blob: outBlob };
}

/**
 * Retry a paused 8K job using its original input (file or selected preview). The
 * WeakMap keeps no project files alive and never stores an API key or result.
 */
interface UpscaleOptions {
  apiKey: string;
  imageBlob: Blob;
  prepareImage?: () => Promise<Blob>;
  targetSize: '4K' | '8K';
  onPollProgress?: (elapsedSec: number) => void;
}

interface UpscaleJob {
  id?: string;
  running?: Promise<Blob>;
}

const pending8K = new WeakMap<Blob, UpscaleJob>();

export async function upscaleNanoBananaAsync(opts: UpscaleOptions): Promise<Blob> {
  if (opts.targetSize === '4K') {
    const source = opts.prepareImage ? await opts.prepareImage() : opts.imageBlob;
    return directUpscale(opts, source);
  }

  const job = pending8K.get(opts.imageBlob) ?? {};
  if (job.running) return job.running;
  pending8K.set(opts.imageBlob, job);
  try {
    job.running = run8K(opts, job);
    const result = await job.running;
    pending8K.delete(opts.imageBlob);
    return result;
  } finally {
    delete job.running;
    if (!job.id) pending8K.delete(opts.imageBlob);
  }
}

async function directUpscale(opts: UpscaleOptions, source: Blob) {
  const result = await generateNanoBananaImage({
    apiKey: opts.apiKey,
    referenceImages: [source],
    imageSize: opts.targetSize,
    task: 'UPSCALE',
  });
  return result.blob;
}

interface InteractionPart {
  type?: string;
  data?: string;
  mime_type?: string;
  inlineData?: { data: string; mimeType?: string };
  inline_data?: { data: string; mime_type?: string };
}

interface Interaction {
  steps?: { type: string; content?: InteractionPart[] }[];
  id?: string;
  status?: string;
  outputs?: InteractionPart[];
  output?: InteractionPart[];
  error?: { message?: string };
}

const unknownRequest = 'Google did not confirm the 8K request. Retrying may start a second generation.';
const pausedRequest = '8K status is temporarily unavailable. Retry to resume the same request.';

async function run8K(opts: UpscaleOptions, job: UpscaleJob): Promise<Blob> {
  const key = opts.apiKey.trim();
  if (key && key === unverifiedVertexKey) {
    return directUpscale(opts, opts.prepareImage ? await opts.prepareImage() : opts.imageBlob);
  }
  let interaction: Interaction;
  if (job.id) {
    interaction = { status: 'queued', id: job.id };
  } else {
    const source = opts.prepareImage ? await opts.prepareImage() : opts.imageBlob;
    const { base64, mimeType } = await blobToBase64(source);
    const start = await fetch(`${API_BASE}/interactions`, {
      ...privateRequest,
      method: 'POST',
      headers: googleHeaders(key, 'POST'),
      signal: AbortSignal.timeout(120_000),
      body: JSON.stringify({
        model: NANO_BANANA_MODEL,
        input: [{ type: 'image', mime_type: mimeType, data: base64 }],
        generation_config: { image_config: { task: 'upscale' } },
        response_format: { type: 'image', image_size: '8K', mime_type: 'image/png' },
        background: true,
      }),
    }).catch(() => {
      throw new Error(unknownRequest);
    });

    // Switching endpoints is safe only when the initial request was explicitly rejected.
    if (
      [400, 404, 405, 422].includes(start.status) ||
      (opts.apiKey.trim().startsWith('AQ.') && [401, 403].includes(start.status))
    ) {
      return directUpscale(opts, source);
    }
    if (!start.ok) {
      if (start.status === 408 || start.status >= 500) throw new Error(unknownRequest);
      throw new Error(`Google rejected the 8K request (HTTP ${start.status}).`);
    }
    interaction = await start.json().catch(() => null);
    if (!interaction) throw new Error(unknownRequest);
    if (typeof interaction.id === 'string' && interaction.id.trim()) job.id = interaction.id;
  }

  const started = Date.now();
  let failures = 0;
  let polls = 0;
  while (interaction.status === 'in_progress' || interaction.status === 'queued') {
    if (!job.id) throw new Error(unknownRequest);
    if (Date.now() - started >= 10 * 60_000 || polls >= 150 || failures >= 4) {
      throw new Error(pausedRequest);
    }

    opts.onPollProgress?.(Math.round((Date.now() - started) / 1000));
    // Healthy jobs poll every 4s. Consecutive failures back off to 8, 16 and 32s.
    await new Promise((resolve) => setTimeout(resolve, 4000 * 2 ** failures));
    polls++;
    const response = await fetch(`${API_BASE}/interactions/${encodeURIComponent(job.id)}`, {
      ...privateRequest,
      headers: googleHeaders(key, 'GET'),
      signal: AbortSignal.timeout(30_000),
    }).catch(() => null);
    if (!response || [408, 429].includes(response.status) || response.status >= 500) {
      failures++;
      continue;
    }
    if (!response.ok)
      throw new Error(`Could not check the 8K request (HTTP ${response.status}). Retry to resume it.`);
    const next: Interaction | null = await response.json().catch(() => null);
    if (
      !next ||
      (next.id && next.id !== job.id) ||
      (!next.status && !next.outputs && !next.output && !next.steps)
    ) {
      failures++;
      continue;
    }
    interaction = next;
    failures = 0;
  }

  if (interaction.status === 'failed' || interaction.status === 'cancelled' || interaction.status === 'canceled') {
    delete job.id;
    throw new Error('Google could not complete the 8K request.');
  }

  const outputs = imageOutputs(interaction);
  if (Array.isArray(outputs)) {
    for (const part of outputs) {
      if (part?.data) return base64ToBlob(part.data, part.mime_type || 'image/png');
      if (part?.inlineData?.data)
        return base64ToBlob(part.inlineData.data, part.inlineData.mimeType || 'image/png');
      if (part?.inline_data?.data)
        return base64ToBlob(part.inline_data.data, part.inline_data.mime_type || 'image/png');
    }
  }
  throw new Error(job.id ? pausedRequest : unknownRequest);
}

/**
 * Frontier multimodal JSON vision analysis powered by Gemini 4 Neon (`gemini-4-neon`)
 * for exact geometry mode, material, specular glare, hero object cutout, surface count & occluders.
 */
export async function analyzeMockupStructureJson<T>(opts: {
  apiKey: string;
  imageBlob: Blob;
  prompt: string;
}): Promise<T> {
  const { base64, mimeType } = await blobToBase64(opts.imageBlob);
  const response = await postGenerateContentRest(opts.apiKey, VISION_REASONING_MODEL, {
    contents: [{ role: 'user', parts: [{ inlineData: { mimeType, data: base64 } }, { text: opts.prompt }] }],
    generationConfig: { responseMimeType: 'application/json', thinkingConfig: { thinkingLevel: 'HIGH' } },
  });
  const parts = response?.candidates?.[0]?.content?.parts ?? [];
  const text = parts
    .filter((part: any) => !part.thought && typeof part.text === 'string')
    .map((part: any) => part.text)
    .join('\n')
    .replace(/```(?:json)?/g, '')
    .trim();
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error('Could not read the surface analysis. Retry the photo.');
  }
}

function imageOutputs(result: Interaction) {
  return (
    result.steps
      ?.filter((s) => s.type === 'model_output')
      .flatMap((s) => s.content ?? [])
      .filter((p) => p.type === 'image') ??
    result.outputs ??
    result.output
  );
}

// Only expose fixed messages. A provider error may echo the key, image, or prompt.
export class MapRejection extends Error {
  constructor(reason: string, status: number, public readonly recovery?: 'compact' | 'settings') {
    super(`${reason} (HTTP ${status}).`);
  }
}

async function mapRejection(response: Response) {
  const { status } = response;
  const body = await response.json().catch(() => null);
  const error = JSON.stringify(body?.error ?? body ?? '').toLowerCase();
  if (/user location|location is not supported|unsupported region/.test(error))
    return new MapRejection('Google does not support this request in the current region', status);
  if (/api[_ ]?key|key_invalid|permission_denied|authentication/.test(error))
    return new MapRejection('Google rejected access. Check your key and model permissions', status);
  if (/safety|blocked|prohibited|content.policy|responsible.ai/.test(error))
    return new MapRejection('Google blocked this input. Review the source photo', status);
  if (/quota|billing|resource_exhausted/.test(error))
    return new MapRejection('Check your Google project quota and billing', status);
  if (status === 413 || /too large|payload size|request size|exceeds.*(limit|bytes)|image dimensions|input image|decode image/.test(error))
    return new MapRejection('Google rejected the reference image or its size', status, 'compact');
  if (/thinking[_ ]?level|generation[_ ]?config|thinking[_ ]?config/.test(error))
    return new MapRejection('Google rejected the generation settings', status, 'settings');
  if (/response[_ ]?format|background|mime[_ ]?type|image[_ ]?(config|size)|unknown name/.test(error))
    return new MapRejection('Google rejected the image output settings', status, 'settings');
  return new MapRejection('Google rejected the map request without a recognized reason', status, 'settings');
}

const MAP_TIMEOUT_MS = 120_000;

// Use one deadline for both Google endpoints, including the response body.
// Aborting the browser's wait cannot guarantee cancellation of a paid generation.
async function postMap(url: string, key: string, payload: object, signal?: AbortSignal) {
  const body = JSON.stringify(payload);
  const controller = new AbortController();
  const stop = () => controller.abort();
  signal?.throwIfAborted();
  signal?.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(() => controller.abort(new DOMException('Map timeout', 'TimeoutError')), MAP_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      ...privateRequest, method: 'POST', signal: controller.signal, headers: googleHeaders(key, 'POST'), body,
    });
    if (!response.ok) {
      if (response.status === 400 || response.status === 413) throw await mapRejection(response);
      const reason = response.status === 429 ? 'Google map quota or rate limit reached'
        : [401, 403].includes(response.status) ? 'Google denied map access. Check key and model permissions'
        : 'Google map request failed';
      throw new MapRejection(reason, response.status);
    }
    return await response.json();
  } catch (error) {
    const cause = controller.signal.reason ?? error;
    if (cause instanceof Error && cause.name === 'TimeoutError')
      throw new Error(`Google timed out after ${MAP_TIMEOUT_MS / 60_000} minutes. Retrying may incur another charge.`);
    signal?.throwIfAborted();
    if (error instanceof MapRejection) throw error;
    if (error instanceof SyntaxError) throw new Error('Google returned an unreadable map response.');
    throw new Error('No response from Google for this map. Check your network or browser restrictions.');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

/** Perception values are data. Never retry an ambiguous request as a lossy photo edit. */
export async function requestMap(
  apiKey: string,
  reference: Blob,
  prompt: string,
  transparent = false,
  imageSize: MapResolution = '2K',
  compatible = false,
  signal?: AbortSignal
) {
  const key = apiKey.trim();
  signal?.throwIfAborted();
  const { base64, mimeType } = await blobToBase64(reference);
  let blob: Blob;
  const vertex = !!key && key === unverifiedVertexKey;
  // A user-initiated retry can also use generateContent for alpha maps.
  // TRANSPARENT guarantees PNG there. Opaque passes need an explicit PNG format.
  if (vertex || (compatible && transparent)) {
    const result = await postMap(generateContentUrl(key, NANO_BANANA_MODEL), key, {
      contents: [{ role: 'user', parts: [{ inlineData: { data: base64, mimeType } }, { text: prompt }] }],
      generationConfig: {
        responseModalities: ['IMAGE'],
        ...(!compatible && { thinkingConfig: { thinkingLevel: 'MEDIUM' } }),
        imageConfig: {
          imageSize,
          ...(vertex && { imageOutputOptions: { mimeType: 'image/png' } }),
          ...(transparent ? { background: 'TRANSPARENT' } : {}),
        },
      },
    }, signal);
    const image = result?.candidates?.[0]?.content?.parts?.find(
      (p: any) => !p.thought && p.inlineData?.data
    )?.inlineData;
    if (!image) throw new Error('Google returned no map.');
    blob = base64ToBlob(image.data, image.mimeType);
  } else {
    const result: Interaction | null = await postMap(API_BASE + '/interactions', key, {
      model: NANO_BANANA_MODEL,
      store: false,
      input: [
        { type: 'image', mime_type: mimeType, data: base64 },
        { type: 'text', text: prompt },
      ],
      ...(!compatible && { generation_config: { thinking_level: 'medium' } }),
      response_format: {
        type: 'image',
        mime_type: 'image/png',
        image_size: imageSize,
        ...(transparent ? { background: 'transparent' } : {}),
      },
    }, signal);
    const image = result && imageOutputs(result)?.find((p) => p.data && (!p.type || p.type === 'image'));
    if (!image?.data) throw new Error('Google returned no map.');
    blob = base64ToBlob(image.data, image.mime_type);
  }
  const bytes = new Uint8Array(await blob.slice(0, 8).arrayBuffer());
  if (blob.type !== 'image/png' || ![137, 80, 78, 71, 13, 10, 26, 10].every((v, i) => bytes[i] === v))
    throw new Error('Expected a lossless PNG map from Google.');
  return blob;
}
