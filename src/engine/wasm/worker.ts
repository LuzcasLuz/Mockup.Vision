/// <reference lib="webworker" />

import { buildPlacementSurface, partitionPlacements } from '../gemini/placementGeometry';

interface WasmExports {
  memory: WebAssembly.Memory;
  alloc(len: number): number;
  dealloc(ptr: number, len: number): void;
  detect_grid_rects(
    rgbaPtr: number,
    width: number,
    height: number,
    cols: number,
    rows: number,
    outRectsPtr: number
  ): number;
  extract_ambient_palette(rgbaPtr: number, width: number, height: number, outRgbPtr: number): void;
  solve_homography(
    srcPtr: number,
    dstPtr: number,
    outHPtr: number,
    outInvHPtr: number
  ): number;
  decode_segmentation(
    maskRgbaPtr: number,
    guideRgbaPtr: number,
    hasGuide: number,
    width: number,
    height: number,
    maxSurfaces: number,
    outSurfacesPtr: number,
    outLabelMapPtr: number
  ): number;
  estimate_3d_faces_meta(
    normalsRgbaPtr: number,
    labelMapPtr: number,
    width: number,
    height: number,
    numSurfaces: number,
    outMetaPtr: number
  ): void;
  refine_surface_alpha?(ptr: number, len: number, width: number): void;
  guided_upsample_alpha(
    guideRgbaPtr: number,
    gw: number,
    gh: number,
    lowLabelPtr: number,
    lw: number,
    lh: number,
    surfaceId: number,
    radius: number,
    eps: number,
    outAlphaPtr: number
  ): void;
  decompose_intrinsic_layers(
    masterRgbaPtr: number,
    hasMaster: number,
    whiteRgbaPtr: number,
    blackRgbaPtr: number,
    hasBlack: number,
    maskAlphaPtr: number,
    width: number,
    height: number,
    outShadingPtr: number,
    outReflectionPtr: number
  ): void;
  build_cylindrical_uv_field(
    normalsRgbaPtr: number,
    hasNormals: number,
    maskAlphaPtr: number,
    width: number,
    height: number,
    outUvPtr: number,
    outMetaPtr: number
  ): void;
  build_irregular_uv_field(
    normalsRgbaPtr: number,
    hasNormals: number,
    depthRgbaPtr: number,
    hasDepth: number,
    maskAlphaPtr: number,
    width: number,
    height: number,
    strength: number,
    iterations: number,
    outUvPtr: number
  ): void;
  zip_measure_size(nameLensPtr: number, dataLensPtr: number, count: number): number;
  zip_store_encode(
    namesPtr: number,
    namesTotal: number,
    nameLensPtr: number,
    dataPtr: number,
    dataTotal: number,
    dataLensPtr: number,
    count: number,
    outBufPtr: number,
    outBufLen: number
  ): number;
  zip_store_parse_toc(
    zipPtr: number,
    zipLen: number,
    outEntriesPtr: number,
    maxEntries: number
  ): number;
}

let wasmPromise: Promise<WasmExports> | null = null;

async function getWasm(): Promise<WasmExports> {
  if (!wasmPromise) {
    wasmPromise = (async () => {
      const resp = await fetch('/wasm/mockup_core.wasm');
      if (!resp.ok) {
        throw new Error(`Failed to fetch WASM binary: ${resp.status}`);
      }
      const bytes = await resp.arrayBuffer();
      const { instance } = await WebAssembly.instantiate(bytes, {});
      return instance.exports as unknown as WasmExports;
    })();
  }
  return wasmPromise;
}

function writeBytes(wasm: WasmExports, data: Uint8Array): number {
  const ptr = wasm.alloc(data.byteLength);
  new Uint8Array(wasm.memory.buffer, ptr, data.byteLength).set(data);
  return ptr;
}

function writeU32s(wasm: WasmExports, data: Uint32Array): number {
  const ptr = wasm.alloc(data.byteLength);
  new Uint32Array(wasm.memory.buffer, ptr, data.length).set(data);
  return ptr;
}

function writeF32s(wasm: WasmExports, data: Float32Array): number {
  const ptr = wasm.alloc(data.byteLength);
  new Float32Array(wasm.memory.buffer, ptr, data.length).set(data);
  return ptr;
}

self.onmessage = async (event: MessageEvent) => {
  const { id, type, payload } = event.data as { id: number; type: string; payload: any };
  try {
    const wasm = await getWasm();

    if (type === 'detectGrid') {
      const { rgba, width, height, cols, rows } = payload as {
        rgba: Uint8Array;
        width: number;
        height: number;
        cols: number;
        rows: number;
      };
      const rgbaPtr = writeBytes(wasm, rgba);
      const outLen = cols * rows * 4 * 4;
      const outPtr = wasm.alloc(outLen);
      const count = wasm.detect_grid_rects(rgbaPtr, width, height, cols, rows, outPtr);
      const rects = new Uint32Array(wasm.memory.buffer, outPtr, count * 4).slice();
      wasm.dealloc(rgbaPtr, rgba.byteLength);
      wasm.dealloc(outPtr, outLen);
      self.postMessage({ id, ok: true, result: { count, rects } }, [rects.buffer]);
      return;
    }

    if (type === 'extractPalette') {
      const { rgba, width, height } = payload as {
        rgba: Uint8Array;
        width: number;
        height: number;
      };
      const rgbaPtr = writeBytes(wasm, rgba);
      const outPtr = wasm.alloc(12);
      wasm.extract_ambient_palette(rgbaPtr, width, height, outPtr);
      const rgb = new Uint8Array(wasm.memory.buffer, outPtr, 12).slice();
      wasm.dealloc(rgbaPtr, rgba.byteLength);
      wasm.dealloc(outPtr, 12);
      self.postMessage({ id, ok: true, result: rgb }, [rgb.buffer]);
      return;
    }

    if (type === 'refineSurfaceAlpha') {
      const { alpha, width } = payload as { alpha: Uint8Array; width: number };
      // A stale cached module or a tight memory budget can still use the raw IDs.
      const ptr = wasm.refine_surface_alpha && wasm.alloc(alpha.length);
      if (ptr) {
        try {
          const plane = new Uint8Array(wasm.memory.buffer, ptr, alpha.length);
          plane.set(alpha);
          wasm.refine_surface_alpha!(ptr, alpha.length, width);
          alpha.set(plane);
        } finally {
          wasm.dealloc(ptr, alpha.length);
        }
      }
      self.postMessage({ id, ok: true, result: alpha }, [alpha.buffer]);
      return;
    }

    if (type === 'partitionPlacements') {
      const { rgba, patches, width, height } = payload;
      const labels = partitionPlacements(rgba, patches, width, height);
      self.postMessage({ id, ok: true, result: labels }, [labels.buffer]);
      return;
    }

    if (type === 'fitPlacements') {
      const { masks, width, height, normals, depth } = payload;
      const surface = buildPlacementSurface(masks, width, height, normals, depth);
      self.postMessage({ id, ok: true, result: { labels: masks.labels, surface } }, [masks.labels.buffer]);
      return;
    }

    if (type === 'solveHomography') {
      const { src, dst } = payload as { src: Float32Array; dst: Float32Array };
      const srcPtr = writeF32s(wasm, src);
      const dstPtr = writeF32s(wasm, dst);
      const outHPtr = wasm.alloc(36);
      const outInvPtr = wasm.alloc(36);
      const ok = wasm.solve_homography(srcPtr, dstPtr, outHPtr, outInvPtr);
      const h = new Float32Array(wasm.memory.buffer, outHPtr, 9).slice();
      const invH = new Float32Array(wasm.memory.buffer, outInvPtr, 9).slice();
      wasm.dealloc(srcPtr, src.byteLength);
      wasm.dealloc(dstPtr, dst.byteLength);
      wasm.dealloc(outHPtr, 36);
      wasm.dealloc(outInvPtr, 36);
      self.postMessage({ id, ok: true, result: { success: ok === 1, h, invH } }, [
        h.buffer,
        invH.buffer,
      ]);
      return;
    }

    if (type === 'decodeSegmentation') {
      const { maskRgba, guideRgba, width, height, maxSurfaces, normalsRgba } = payload as {
        maskRgba: Uint8Array;
        guideRgba?: Uint8Array;
        width: number;
        height: number;
        maxSurfaces: number;
        normalsRgba?: Uint8Array;
      };
      const maskPtr = writeBytes(wasm, maskRgba);
      const guidePtr = guideRgba ? writeBytes(wasm, guideRgba) : 0;
      const surfBytes = maxSurfaces * 16 * 4;
      const surfPtr = wasm.alloc(surfBytes);
      const labelBytes = width * height;
      const labelPtr = wasm.alloc(labelBytes);

      const count = wasm.decode_segmentation(
        maskPtr,
        guidePtr,
        guideRgba ? 1 : 0,
        width,
        height,
        maxSurfaces,
        surfPtr,
        labelPtr
      );

      let meta3D: Float32Array | null = null;
      if (normalsRgba && count > 0) {
        const normPtr = writeBytes(wasm, normalsRgba);
        const metaBytes = count * 6 * 4;
        const metaPtr = wasm.alloc(metaBytes);
        wasm.estimate_3d_faces_meta(normPtr, labelPtr, width, height, count, metaPtr);
        meta3D = new Float32Array(wasm.memory.buffer, metaPtr, count * 6).slice();
        wasm.dealloc(normPtr, normalsRgba.byteLength);
        wasm.dealloc(metaPtr, metaBytes);
      }

      const surfaces = new Float32Array(wasm.memory.buffer, surfPtr, count * 16).slice();
      const labelMap = new Uint8Array(wasm.memory.buffer, labelPtr, labelBytes).slice();

      wasm.dealloc(maskPtr, maskRgba.byteLength);
      if (guideRgba && guidePtr) wasm.dealloc(guidePtr, guideRgba.byteLength);
      wasm.dealloc(surfPtr, surfBytes);
      wasm.dealloc(labelPtr, labelBytes);

      const transfer: Transferable[] = [surfaces.buffer, labelMap.buffer];
      if (meta3D) transfer.push(meta3D.buffer);
      self.postMessage({ id, ok: true, result: { count, surfaces, labelMap, meta3D } }, transfer);
      return;
    }

    if (type === 'guidedUpsampleAlpha') {
      const { guideRgba, gw, gh, lowLabel, lw, lh, surfaceId, radius, eps } = payload;
      const guidePtr = writeBytes(wasm, guideRgba);
      const lowPtr = writeBytes(wasm, lowLabel);
      const outLen = gw * gh;
      const outPtr = wasm.alloc(outLen);
      wasm.guided_upsample_alpha(
        guidePtr,
        gw,
        gh,
        lowPtr,
        lw,
        lh,
        surfaceId,
        radius,
        eps,
        outPtr
      );
      const alpha = new Uint8Array(wasm.memory.buffer, outPtr, outLen).slice();
      wasm.dealloc(guidePtr, guideRgba.byteLength);
      wasm.dealloc(lowPtr, lowLabel.byteLength);
      wasm.dealloc(outPtr, outLen);
      self.postMessage({ id, ok: true, result: alpha }, [alpha.buffer]);
      return;
    }

    if (type === 'decomposeIntrinsic') {
      const { whiteRgba, blackRgba, maskAlpha, width, height } = payload as {
        whiteRgba: Uint8Array;
        blackRgba?: Uint8Array;
        maskAlpha: Uint8Array;
        width: number;
        height: number;
      };
      const whitePtr = writeBytes(wasm, whiteRgba);
      const blackPtr = blackRgba ? writeBytes(wasm, blackRgba) : 0;
      const maskPtr = writeBytes(wasm, maskAlpha);
      const outBytes = width * height * 4;
      const shadingPtr = wasm.alloc(outBytes);
      const reflPtr = wasm.alloc(outBytes);

      wasm.decompose_intrinsic_layers(
        0, 0, // Disable the optional photo texture pass in the WASM ABI.
        whitePtr,
        blackPtr,
        blackRgba ? 1 : 0,
        maskPtr,
        width,
        height,
        shadingPtr,
        reflPtr
      );

      const shading = new Uint8Array(wasm.memory.buffer, shadingPtr, outBytes).slice();
      const reflection = new Uint8Array(wasm.memory.buffer, reflPtr, outBytes).slice();

      wasm.dealloc(whitePtr, whiteRgba.byteLength);
      if (blackRgba && blackPtr) wasm.dealloc(blackPtr, blackRgba.byteLength);
      wasm.dealloc(maskPtr, maskAlpha.byteLength);
      wasm.dealloc(shadingPtr, outBytes);
      wasm.dealloc(reflPtr, outBytes);

      self.postMessage({ id, ok: true, result: { shading, reflection } }, [
        shading.buffer,
        reflection.buffer,
      ]);
      return;
    }

    if (type === 'buildCylindricalUv') {
      const { normalsRgba, maskAlpha, width, height } = payload as {
        normalsRgba?: Uint8Array;
        maskAlpha: Uint8Array;
        width: number;
        height: number;
      };
      const normPtr = normalsRgba ? writeBytes(wasm, normalsRgba) : 0;
      const maskPtr = writeBytes(wasm, maskAlpha);
      const uvBytes = width * height * 2 * 4;
      const uvPtr = wasm.alloc(uvBytes);
      const metaPtr = wasm.alloc(16);

      wasm.build_cylindrical_uv_field(
        normPtr,
        normalsRgba ? 1 : 0,
        maskPtr,
        width,
        height,
        uvPtr,
        metaPtr
      );

      const uv = new Float32Array(wasm.memory.buffer, uvPtr, width * height * 2).slice();
      const meta = new Float32Array(wasm.memory.buffer, metaPtr, 4).slice();

      if (normalsRgba && normPtr) wasm.dealloc(normPtr, normalsRgba.byteLength);
      wasm.dealloc(maskPtr, maskAlpha.byteLength);
      wasm.dealloc(uvPtr, uvBytes);
      wasm.dealloc(metaPtr, 16);

      self.postMessage({ id, ok: true, result: { uv, meta } }, [uv.buffer, meta.buffer]);
      return;
    }

    if (type === 'buildIrregularUv') {
      const { normalsRgba, depthRgba, maskAlpha, width, height, strength, iterations } = payload as {
        normalsRgba?: Uint8Array;
        depthRgba?: Uint8Array;
        maskAlpha: Uint8Array;
        width: number;
        height: number;
        strength: number;
        iterations: number;
      };
      const normPtr = normalsRgba ? writeBytes(wasm, normalsRgba) : 0;
      const depthPtr = depthRgba ? writeBytes(wasm, depthRgba) : 0;
      const maskPtr = writeBytes(wasm, maskAlpha);
      const uvBytes = width * height * 2 * 4;
      const uvPtr = wasm.alloc(uvBytes);

      wasm.build_irregular_uv_field(
        normPtr,
        normalsRgba ? 1 : 0,
        depthPtr,
        depthRgba ? 1 : 0,
        maskPtr,
        width,
        height,
        strength,
        iterations,
        uvPtr
      );

      const uv = new Float32Array(wasm.memory.buffer, uvPtr, width * height * 2).slice();

      if (normalsRgba && normPtr) wasm.dealloc(normPtr, normalsRgba.byteLength);
      if (depthRgba && depthPtr) wasm.dealloc(depthPtr, depthRgba.byteLength);
      wasm.dealloc(maskPtr, maskAlpha.byteLength);
      wasm.dealloc(uvPtr, uvBytes);

      self.postMessage({ id, ok: true, result: { uv } }, [uv.buffer]);
      return;
    }

    if (type === 'zipEncode') {
      const { entries } = payload as { entries: Array<{ name: string; data: Uint8Array }> };
      const enc = new TextEncoder();
      const nameBytesArr = entries.map((e) => enc.encode(e.name));
      const nameLens = new Uint32Array(nameBytesArr.map((b) => b.byteLength));
      const dataLens = new Uint32Array(entries.map((e) => e.data.byteLength));

      const totalNames = nameLens.reduce((a, b) => a + b, 0);
      const totalData = dataLens.reduce((a, b) => a + b, 0);
      const namesConcat = new Uint8Array(totalNames);
      const dataConcat = new Uint8Array(totalData);

      let nOff = 0;
      let dOff = 0;
      for (let i = 0; i < entries.length; i++) {
        namesConcat.set(nameBytesArr[i], nOff);
        nOff += nameBytesArr[i].byteLength;
        dataConcat.set(entries[i].data, dOff);
        dOff += entries[i].data.byteLength;
      }

      const nlPtr = writeU32s(wasm, nameLens);
      const dlPtr = writeU32s(wasm, dataLens);
      const outLen = wasm.zip_measure_size(nlPtr, dlPtr, entries.length);
      const namesPtr = writeBytes(wasm, namesConcat);
      const dataPtr = writeBytes(wasm, dataConcat);
      const outPtr = wasm.alloc(outLen);

      const written = wasm.zip_store_encode(
        namesPtr,
        totalNames,
        nlPtr,
        dataPtr,
        totalData,
        dlPtr,
        entries.length,
        outPtr,
        outLen
      );

      const zipBytes = new Uint8Array(wasm.memory.buffer, outPtr, written).slice();

      wasm.dealloc(nlPtr, nameLens.byteLength);
      wasm.dealloc(dlPtr, dataLens.byteLength);
      wasm.dealloc(namesPtr, totalNames);
      wasm.dealloc(dataPtr, totalData);
      wasm.dealloc(outPtr, outLen);

      self.postMessage({ id, ok: true, result: zipBytes }, [zipBytes.buffer]);
      return;
    }

    if (type === 'zipParse') {
      const { zipBytes, only } = payload as { zipBytes: Uint8Array; only?: string[] };
      const wanted = only ? new Set(only) : null;
      // A ZIP32 directory can have 65535 entries. Older large collections put
      // their manifest last, beyond the first 128 entries.
      const maxEntries = Math.min(65535, Math.max(1, Math.floor(zipBytes.byteLength / (30 + 46))));
      const zipPtr = writeBytes(wasm, zipBytes);
      const tocBytes = maxEntries * 4 * 4;
      const tocPtr = wasm.alloc(tocBytes);

      const count = wasm.zip_store_parse_toc(zipPtr, zipBytes.byteLength, tocPtr, maxEntries);
      const toc = new Uint32Array(wasm.memory.buffer, tocPtr, count * 4).slice();

      wasm.dealloc(zipPtr, zipBytes.byteLength);
      wasm.dealloc(tocPtr, tocBytes);

      const dec = new TextDecoder();
      const files: Array<{ name: string; data: Uint8Array }> = [];
      const transfer: Transferable[] = [];
      for (let i = 0; i < count; i++) {
        const nOff = toc[i * 4];
        const nLen = toc[i * 4 + 1];
        const dOff = toc[i * 4 + 2];
        const dLen = toc[i * 4 + 3];
        const name = dec.decode(zipBytes.subarray(nOff, nOff + nLen));
        if (wanted && !wanted.has(name)) continue;
        const data = zipBytes.slice(dOff, dOff + dLen);
        files.push({ name, data });
        transfer.push(data.buffer);
      }

      self.postMessage({ id, ok: true, result: files }, transfer);
      return;
    }

    throw new Error(`Unknown WASM worker operation: ${type}`);
  } catch (err) {
    self.postMessage({
      id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
