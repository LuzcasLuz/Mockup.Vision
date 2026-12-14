import { MAP_KEYS, type MapKey, type MockupScene } from '../types/mockup';

export type ImageKind = 'master' | 'lighting' | 'data' | 'artwork';
export interface ImageJob { source: Blob; kind: ImageKind }
export interface PreparedImage { blob: Blob; thumbnail?: Blob; preview?: Blob }
type Result = PreparedImage | null;

// Blobs are immutable. Editing a pose, crop or slider reuses the pixels, while
// replacing an image or regenerating a map naturally selects a new cache entry.
const prepared = new WeakMap<Blob, Partial<Record<ImageKind, Promise<Result>>>>();
let worker: Worker | undefined;
let retire: ReturnType<typeof setTimeout>;
let queue: Promise<unknown> = Promise.resolve();

// One image at a time, including during an explicit save. Only blobs cross the
// worker boundary, never the editor's live canvases, video or ImageBitmaps.
function processImage(job: ImageJob): Promise<Result> {
  clearTimeout(retire);
  return new Promise<Result>(resolve => {
    const stop = () => {
      worker?.terminate();
      worker = undefined;
    };
    const failed = () => { clearTimeout(timer); stop(); resolve(null); };
    const timer = setTimeout(failed, 90_000);
    try {
      worker ??= new Worker(new URL('./projectImageWorker.ts', import.meta.url), { type: 'module' });
      const encoder = worker;
      encoder.onerror = encoder.onmessageerror = failed;
      encoder.onmessage = ({ data }: MessageEvent<Result>) => {
        clearTimeout(timer);
        encoder.onmessage = encoder.onerror = encoder.onmessageerror = null;
        retire = setTimeout(stop, 15_000);
        resolve(data);
      };
      encoder.postMessage(job);
    } catch {
      failed();
    }
  });
}

export function prepareImage(source: Blob, kind: ImageKind): Promise<Result> {
  if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined' ||
      source.type === 'image/svg+xml') return Promise.resolve(null);
  if ((kind === 'lighting' || kind === 'data') && (source.type === 'image/webp' || source.size < 4096)) {
    return Promise.resolve({ blob: source });
  }
  const cache = prepared.get(source) ?? {};
  if (cache[kind]) return cache[kind];
  const task = queue.then(() => processImage({ source, kind }));
  queue = task.then(result => { if (!result) delete cache[kind]; });
  cache[kind] = task;
  prepared.set(source, cache);
  return task;
}

export const mapKind = (key: MapKey): ImageKind =>
  key === 'white' || key === 'black' || key === 'cutout' ? 'lighting' : 'data';

function* images(scene: MockupScene): Generator<ImageJob> {
  const l = scene.layers;
  yield { source: l.masterBlob, kind: 'master' };
  yield { source: l.whitePlateBlob, kind: 'lighting' };
  if (l.reflectionBlob) yield { source: l.reflectionBlob, kind: 'lighting' };
  for (const surface of scene.surfaces) for (const { media } of surface.elements) {
    if (media.kind === 'image') yield { source: media.blob, kind: 'artwork' };
  }
  for (const key of MAP_KEYS) {
    const source = l.perception?.maps[key];
    if (source) yield { source, kind: mapKind(key) };
  }
  if (l.depthBlob) yield { source: l.depthBlob, kind: 'data' };
}

/** Yield between images. Cancelling a visit leaves at most one in-flight job,
 * which a save can still reuse. Never enqueue the entire gallery up front. */
export function warmProjectImages(scenes: MockupScene[], active: MockupScene) {
  let cancelled = false;
  let idle: number | undefined;
  let timer: number;
  function* work() {
    yield* images(active);
    for (const scene of scenes) if (scene.id !== active.id) yield* images(scene);
  }
  const jobs = work();
  let running = false;
  const next = async () => {
    if (cancelled || document.hidden || running) return;
    for (let job = jobs.next(); !job.done; job = jobs.next()) {
      const { source, kind } = job.value;
      if (prepared.get(source)?.[kind]) continue;
      running = true;
      await prepareImage(source, kind);
      running = false;
      if (!cancelled && !document.hidden) schedule();
      return;
    }
    document.removeEventListener('visibilitychange', resume);
  };
  function schedule() {
    if (window.requestIdleCallback) idle = window.requestIdleCallback(next);
    else timer = window.setTimeout(next, 100);
  }
  function resume() {
    clearTimeout(timer);
    if (idle !== undefined) window.cancelIdleCallback(idle);
    if (!document.hidden && !running) timer = window.setTimeout(schedule, 1000);
  }
  document.addEventListener('visibilitychange', resume);
  resume();
  return () => {
    cancelled = true;
    clearTimeout(timer);
    if (idle !== undefined) window.cancelIdleCallback(idle);
    document.removeEventListener('visibilitychange', resume);
  };
}
