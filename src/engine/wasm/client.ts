import type { PlacementMasks } from '../gemini/placementMasks';
import type { AmbientPalette, Point2D, MockupSurface } from '../../types/mockup';

class WasmEngineClient {
  private worker: Worker | null = null;
  private reqId = 1;
  private pending = new Map<
    number,
    { resolve: (val: any) => void; reject: (err: Error) => void }
  >();

  private getWorker(): Worker {
    if (!this.worker) {
      this.worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
      this.worker.onmessage = (e: MessageEvent) => {
        const { id, ok, result, error } = e.data;
        const job = this.pending.get(id);
        if (!job) return;
        this.pending.delete(id);
        if (ok) job.resolve(result);
        else job.reject(new Error(error || 'WASM Worker error'));
      };
      this.worker.onerror = (e) => {
        for (const [, job] of this.pending) {
          job.reject(new Error(e.message || 'WASM Worker crashed'));
        }
        this.pending.clear();
        this.worker = null;
      };
    }
    return this.worker;
  }

  private call<T>(type: string, payload: any, transfer: Transferable[] = []): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = this.reqId++;
      this.pending.set(id, { resolve, reject });
      this.getWorker().postMessage({ id, type, payload }, transfer);
    });
  }

  async detectGrid(
    rgba: Uint8Array,
    width: number,
    height: number,
    cols = 4,
    rows = 3
  ): Promise<Array<{ x: number; y: number; w: number; h: number }>> {
    const copy = rgba.slice();
    const { count, rects } = await this.call<{ count: number; rects: Uint32Array }>(
      'detectGrid',
      { rgba: copy, width, height, cols, rows },
      [copy.buffer]
    );
    const result = [];
    for (let i = 0; i < count; i++) {
      result.push({
        x: rects[i * 4],
        y: rects[i * 4 + 1],
        w: rects[i * 4 + 2],
        h: rects[i * 4 + 3],
      });
    }
    return result;
  }

  async extractAmbientPalette(
    rgba: Uint8Array,
    width: number,
    height: number
  ): Promise<AmbientPalette> {
    const copy = rgba.slice();
    const rgb = await this.call<Uint8Array>(
      'extractPalette',
      { rgba: copy, width, height },
      [copy.buffer]
    );
    const hex = (i: number) =>
      `#${rgb[i].toString(16).padStart(2, '0')}${rgb[i + 1].toString(16).padStart(2, '0')}${rgb[i + 2].toString(16).padStart(2, '0')}`;
    return {
      leftBg: hex(0),
      rightBg: hex(3),
      wordmarkTint: hex(6),
      controlBg: hex(9),
    };
  }

  async partitionPlacements(rgba: Uint8Array, patches: PlacementMasks['patches'], width: number, height: number) {
    return this.call<Uint8Array>('partitionPlacements', { rgba, patches, width, height }, [rgba.buffer]);
  }

  /** Fit projections to the supplied AI labels without moving their boundaries. */
  async fitPlacements(masks: PlacementMasks, width: number, height: number,
    normals?: Uint8Array, depth?: Uint8Array) {
    const transfer: Transferable[] = [masks.labels.buffer];
    if (normals) transfer.push(normals.buffer);
    if (depth) transfer.push(depth.buffer);
    return this.call<{ labels: Uint8Array; surface: MockupSurface }>('fitPlacements',
      { masks, width, height, normals, depth }, transfer);
  }

  async solveHomography(
    corners: [Point2D, Point2D, Point2D, Point2D]
  ): Promise<{ h: number[]; invH: number[] }> {
    const src = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
    const dst = new Float32Array([
      corners[0].x,
      corners[0].y,
      corners[1].x,
      corners[1].y,
      corners[2].x,
      corners[2].y,
      corners[3].x,
      corners[3].y,
    ]);
    const res = await this.call<{ success: boolean; h: Float32Array; invH: Float32Array }>(
      'solveHomography',
      { src, dst },
      [src.buffer, dst.buffer]
    );
    if (!res.success) {
      const id = [1, 0, 0, 0, 1, 0, 0, 0, 1];
      return { h: id, invH: id };
    }
    return { h: Array.from(res.h), invH: Array.from(res.invH) };
  }

  async decodeSegmentation(
    maskRgba: Uint8Array,
    width: number,
    height: number,
    maxSurfaces = 6,
    normalsRgba?: Uint8Array,
    guideRgba?: Uint8Array
  ): Promise<{
    surfaces: Array<{
      id: number;
      areaRatio: number;
      bbox: [number, number, number, number];
      corners: [Point2D, Point2D, Point2D, Point2D];
      aspectRatio: number;
      normal3D?: [number, number, number];
      planarity?: number;
    }>;
    labelMap: Uint8Array;
  }> {
    const maskCopy = maskRgba.slice();
    const guideCopy = guideRgba ? guideRgba.slice() : undefined;
    const normCopy = normalsRgba ? normalsRgba.slice() : undefined;
    const transfer: Transferable[] = [maskCopy.buffer];
    if (guideCopy) transfer.push(guideCopy.buffer);
    if (normCopy) transfer.push(normCopy.buffer);

    const res = await this.call<{
      count: number;
      surfaces: Float32Array;
      labelMap: Uint8Array;
      meta3D: Float32Array | null;
    }>(
      'decodeSegmentation',
      {
        maskRgba: maskCopy,
        guideRgba: guideCopy,
        width,
        height,
        maxSurfaces,
        normalsRgba: normCopy,
      },
      transfer
    );

    const parsed = [];
    for (let i = 0; i < res.count; i++) {
      const b = i * 16;
      const meta = res.meta3D;
      parsed.push({
        id: Math.round(res.surfaces[b]),
        areaRatio: res.surfaces[b + 1],
        bbox: [
          res.surfaces[b + 2],
          res.surfaces[b + 3],
          res.surfaces[b + 4],
          res.surfaces[b + 5],
        ] as [number, number, number, number],
        corners: [
          { x: res.surfaces[b + 6], y: res.surfaces[b + 7] },
          { x: res.surfaces[b + 8], y: res.surfaces[b + 9] },
          { x: res.surfaces[b + 10], y: res.surfaces[b + 11] },
          { x: res.surfaces[b + 12], y: res.surfaces[b + 13] },
        ] as [Point2D, Point2D, Point2D, Point2D],
        aspectRatio: res.surfaces[b + 14],
        normal3D: meta
          ? ([meta[i * 6], meta[i * 6 + 1], meta[i * 6 + 2]] as [number, number, number])
          : undefined,
        planarity: meta ? meta[i * 6 + 5] : undefined,
      });
    }

    return { surfaces: parsed, labelMap: res.labelMap };
  }

  /** Transfer the temporary coverage plane. Surface IDs stay on the caller's side. */
  refineSurfaceAlpha(alpha: Uint8Array<ArrayBuffer>, width: number) {
    return this.call<Uint8Array<ArrayBuffer>>('refineSurfaceAlpha', { alpha, width }, [alpha.buffer]);
  }

  async guidedUpsampleAlpha(
    guideRgba: Uint8Array,
    gw: number,
    gh: number,
    lowLabel: Uint8Array,
    lw: number,
    lh: number,
    surfaceId = 0,
    radius = 6,
    eps = 0.002
  ): Promise<Uint8Array> {
    const gCopy = guideRgba.slice();
    const lCopy = lowLabel.slice();
    return this.call<Uint8Array>(
      'guidedUpsampleAlpha',
      { guideRgba: gCopy, gw, gh, lowLabel: lCopy, lw, lh, surfaceId, radius, eps },
      [gCopy.buffer, lCopy.buffer]
    );
  }

  async decomposeIntrinsic(
    whiteRgba: Uint8Array,
    blackRgba: Uint8Array | undefined,
    maskAlpha: Uint8Array,
    width: number,
    height: number
  ): Promise<{ shading: Uint8Array; reflection: Uint8Array }> {
    const wCopy = whiteRgba.slice();
    const bCopy = blackRgba ? blackRgba.slice() : undefined;
    const mCopy = maskAlpha.slice();
    const transfer: Transferable[] = [wCopy.buffer, mCopy.buffer];
    if (bCopy) transfer.push(bCopy.buffer);
    return this.call<{ shading: Uint8Array; reflection: Uint8Array }>(
      'decomposeIntrinsic',
      { whiteRgba: wCopy, blackRgba: bCopy, maskAlpha: mCopy, width, height },
      transfer
    );
  }

  async buildCylindricalUv(
    normalsRgba: Uint8Array | undefined,
    maskAlpha: Uint8Array,
    width: number,
    height: number
  ): Promise<{
    uv: Float32Array;
    wrapAspect: number;
    cameraPitchRad: number;
    axisAngleRad: number;
  }> {
    const nCopy = normalsRgba ? normalsRgba.slice() : undefined;
    const mCopy = maskAlpha.slice();
    const transfer: Transferable[] = [mCopy.buffer];
    if (nCopy) transfer.push(nCopy.buffer);

    const { uv, meta } = await this.call<{ uv: Float32Array; meta: Float32Array }>(
      'buildCylindricalUv',
      { normalsRgba: nCopy, maskAlpha: mCopy, width, height },
      transfer
    );
    return {
      uv,
      wrapAspect: meta[0],
      cameraPitchRad: meta[1],
      axisAngleRad: meta[2],
    };
  }

  async buildIrregularUv(
    normalsRgba: Uint8Array | undefined,
    depthRgba: Uint8Array | undefined,
    maskAlpha: Uint8Array,
    width: number,
    height: number,
    strength = 1.0,
    iterations = 48
  ): Promise<Float32Array> {
    const nCopy = normalsRgba ? normalsRgba.slice() : undefined;
    const dCopy = depthRgba ? depthRgba.slice() : undefined;
    const mCopy = maskAlpha.slice();
    const transfer: Transferable[] = [mCopy.buffer];
    if (nCopy) transfer.push(nCopy.buffer);
    if (dCopy) transfer.push(dCopy.buffer);

    const { uv } = await this.call<{ uv: Float32Array }>(
      'buildIrregularUv',
      {
        normalsRgba: nCopy,
        depthRgba: dCopy,
        maskAlpha: mCopy,
        width,
        height,
        strength,
        iterations,
      },
      transfer
    );
    return uv;
  }

  /** Archive callers own these temporary buffers. Transfer them once, without a second project-sized copy. */
  async encodeMockupZip(entries: Array<{ name: string; data: Uint8Array }>): Promise<Uint8Array> {
    const buffers = new Set(entries.map(e => e.data.buffer).filter(b => b instanceof ArrayBuffer));
    return this.call<Uint8Array>('zipEncode', { entries }, [...buffers]);
  }

  /** Consumes a fresh archive buffer from Blob.arrayBuffer(). */
  async parseMockupZip(zipBytes: Uint8Array, only?: string[]): Promise<Map<string, Uint8Array>> {
    const files = await this.call<Array<{ name: string; data: Uint8Array }>>(
      'zipParse',
      { zipBytes, only },
      zipBytes.buffer instanceof ArrayBuffer ? [zipBytes.buffer] : []
    );
    const map = new Map<string, Uint8Array>();
    for (const f of files) {
      map.set(f.name, f.data);
    }
    return map;
  }
}

export const wasmEngine = new WasmEngineClient();
