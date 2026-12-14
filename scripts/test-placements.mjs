// Run the geometry and packing tests without a browser, network or model key.
import assert from 'node:assert/strict';
import { createServer } from 'vite';

const vite = await createServer({
  configFile: false,
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
try {
  const load = (name) => vite.ssrLoadModule('/src/engine/' + name + '.ts');
  const { maskOffsetPx, maskRadius, offsetMaskPixels } = await load('maskOffset');
  {
    const input = new Uint8Array(11 * 11 * 4);
    const p = (x, y = 5) => (11 * y + x) * 4;
    for (let y = 0; y < 11; y++) {
      for (let x = 3; x < 8; x++) input.set([0, x < 5 ? 7 : 14, 0, 255], p(x, y));
    }
    const original = input.slice();
    assert.equal(maskOffsetPx(), 0);
    assert.equal(maskOffsetPx(NaN), 0);
    assert.equal(maskOffsetPx(999), 8);
    assert.equal(maskOffsetPx(-0.46), -0.5);
    assert.equal(maskRadius({ compositing: { maskOffset: 0.25 }, masterWidth: 4096 }, 2048), 0.125);
    const shift = (radius) => offsetMaskPixels(input, 11, 11, radius);
    assert.equal(shift(0), input);
    assert.equal(shift(0.25)[p(2) + 3], 64);
    assert.equal(shift(-0.25)[p(3) + 3], 191);
    const expanded = shift(1.5), inset = shift(-1.5);
    assert.equal(expanded[p(1) + 3], 128);
    assert.equal(expanded[p(1) + 1], 7);
    assert.equal(expanded[p(9) + 1], 14);
    assert.equal(inset[p(4) + 3], 128);
    assert.equal(inset[p(5, 0) + 3], 255); // No inset along the image boundary.
    assert.equal(inset[p(4) + 1], 7);
    assert.equal(inset[p(5) + 1], 14);
    assert.deepEqual(input, original);
    input[p(6) + 3] = 0;
    assert.equal(shift(1)[p(6) + 3], 255);
    assert.equal(shift(-1)[p(5) + 3], 0);
  }
  const { normalizeAnalysis, artworkGroups } = await load('gemini/placementMasks');
  const { buildPlacementSurface, packPlacementMask, partitionPlacements } =
    await load('gemini/placementGeometry');
  const { MAX_PLACEMENTS, GRID, meshAtlas, placementIndex, warpUv, unwarpUv } = await load('placements');
  const { artworkProjection, photoView } = await load('mockupProjection');
  {
    // A checkerboard taller and wider than a bottle label crosses both silhouettes.
    const { projectSelection } = await vite.ssrLoadModule('/src/components/studio/ProjectedSelection.tsx');
    const width = 1000, height = 1200;
    const labels = new Uint8Array(width * height), normals = new Uint8Array(width * height * 4);
    for (let x = 205; x <= 792; x++) {
      const t = (x - 498) / 294, z = Math.sqrt(1 - t * t);
      const top = Math.round(292 + 56 * z);
      for (let y = top; y < top + 568; y++) {
        labels[y * width + x] = 1;
        normals.set([128 + Math.round(126 * t), 128, 128 + Math.floor(126 * z), 255], 4 * (y * width + x));
      }
    }
    const patch = {
      hint: { object: 1, shape: 'cylinder' },
      h: [.64, 0, .18, 0, .48, .24, 0, 0, 1],
      invH: [1 / .64, 0, -.18 / .64, 0, 1 / .48, -.24 / .48, 0, 0, 1],
      corners: [{ x: .18, y: .24 }, { x: .82, y: .24 }, { x: .82, y: .72 }, { x: .18, y: .72 }],
    };
    const bottle = buildPlacementSurface({ labels, patches: [patch] }, width, height, normals);
    const view = photoView(width, height, [0, 0, 1, 1], 0);
    const compositing = { displacementStrength: 1, wrapOffsetU: 0, wrapSpan: 1 };
    const proj = artworkProjection({ layers: {}, compositing }, bottle, view);
    assert.equal(proj.shape, 'cylinder');
    for (const v of [-.3, 1.25]) {
      for (let i = 0; i <= 16; i++) {
        const u = -.06 + 1.32 * i / 16;
        const p = proj.project(u, v), pick = proj.toUV(view.toMaster(p.x, p.y));
        assert.ok(Math.hypot(pick.x - u, pick.y - v) < .001, 'Inverse failed at ' + [u, v]);
      }
    }
    const art = { x: .6, y: .475, width: 1.32, height: 1.55, rotation: 0 };
    assert.equal(projectSelection(art, proj.aspect, proj.project).outline, undefined);
    for (const rotation of [0, 12]) {
      const { corners, mids, outline } = projectSelection({ ...art, rotation }, proj.aspect, proj.project, {}, proj.shape);
      const steps = outline.length / 4;
      for (const [i, a] of corners.entries()) {
        const b = corners[(i + 1) % 4], mid = outline[i * steps + steps / 2];
        assert.ok(Math.hypot(mid.x - mids[i].x, mid.y - mids[i].y) < 1e-6);
        for (let j = i * steps; j < (i + 1) * steps; j++) {
          const p = outline[j], q = outline[(j + 1) % outline.length];
          assert.ok((q.x - p.x) * (b.x - a.x) + (q.y - p.y) * (b.y - a.y) > 0, 'Selection doubles back');
        }
      }
    }
  }
  const { shareArtwork } = await load('project');
  const { decodeRegions, colors, readPrintMask, readSavedRegionMask, UnassignedMaskArea } = await load('gemini/segmentation');
  const { depthCoordinate, decodeDepth, decodeNormals, readObjectMask } = await load('gemini/perception');
  {
    // A rotated, off-center display inside an enlarged phone. Both masks have
    // the same canvas aspect and the bad silhouette covers the ENTIRE display.
    const w = 120, h = 150, labels = new Uint8Array(w * h);
    const grid = { labels, w, h };
    const phone = { placements: [{ product: 'phone' }] };
    function product(scale, legacy = false, bodyScale = scale) {
      const pixels = new Uint8Array(4 * w * h);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const u = .8 * (x - 78) + .6 * (y - 56);
        const v = .8 * (y - 56) - .6 * (x - 78);
        const inside = s => Math.abs(u) < 10 * s && Math.abs(v) < 20 * s;
        if (inside(1)) labels[i] = 1;
        const body = inside(1.15 * bodyScale);
        pixels.set([body ? 255 : 0, body && !inside(scale) ? 255 : 0,
          body && !inside(scale) ? 255 : 0, legacy && !body ? 0 : 255], 4 * i);
      }
      return pixels;
    }
    const good = product(1);
    const alpha = readObjectMask(good, w, h, grid, 'product', phone);
    assert.ok(alpha[56 * w + 78] && !alpha[0]);
    assert.deepEqual(alpha, readObjectMask(product(1, true), w, h, grid, 'alpha', phone));
    assert.throws(() => readObjectMask(product(2.3), w, h, grid, 'product'), /align/);
    assert.throws(() => readObjectMask(product(1, false, 2), w, h, grid, 'product', phone), /too large/);
    assert.throws(() => readObjectMask(product(2.3, true), w, h, grid, 'alpha', phone), /too large/);
    assert.doesNotThrow(() => readObjectMask(product(1, false, 2), w, h, grid, 'product',
      { placements: [{ product: 'laptop' }] }));
    assert.throws(() => readObjectMask(good, h, w, grid, 'product'), /framing/);
    // A small neighbor must not disappear even if global overlap exceeds 95%.
    for (let y = 5; y < 10; y++) for (let x = 2; x < 7; x++) labels[y * w + x] = 2;
    assert.throws(() => readObjectMask(good, w, h, grid, 'product'), /align/);
    labels.forEach((id, i) => { if (id === 2) good[4 * i] = 255; });
    good[4 * (6 * w + 1)] = 96;
    const pair = readObjectMask(good, w, h, grid, 'product', phone);
    assert.equal(pair[6 * w + 1], 96);
    assert.equal(pair[6 * w + 4], 255);
    assert.equal(pair[6 * w + 20], 0);
  }
  const { pageLayout, computeFlatNet } = await load('flatNet');
  {
    const { PerspectiveCamera, Vector3 } = await import('three');
    const { calibrateBox, fitBox, turnUv } = await load('three/boxGeometry');
    const { createFittedCanvasElement } = await load('gpu/SurfaceCompositor');
    for (const [width, height, depth, sign, turn, noise] of [
      [3, 1, 2, 1, 0, 0],
      [1, 3, 1.5, -1, 1, 0],
      [6, 1, 4, 1, 3, 0],
      [3, 1, 2, -1, 2, 1.5],
    ]) {
      const W = sign === 1 ? 1600 : 1000, H = 1200;
      const camera = new PerspectiveCamera(42, W/H, .1, 80);
      camera.position.set(sign*6, 5, 9);
      camera.lookAt(.5, -.2, 0);
      camera.rotateZ(.08);
      camera.updateMatrixWorld(true);
      const faces = [[2,6,7,3], [3,7,5,1], sign > 0 ? [7,6,4,5] : [2,3,1,0]];
      const media = { width: 180, height: 120 };
      const boards = faces.map((vertices, i) => {
        const corners = vertices.map((vertex, j) => {
          const p = new Vector3((vertex & 4 ? .5 : -.5)*width, (vertex & 2 ? .5 : -.5)*height,
            (vertex & 1 ? .5 : -.5)*depth).project(camera);
          return { x: .5 + p.x/2 + noise*Math.cos(i+j)/W, y: .5 - p.y/2 + noise*Math.sin(i-j)/H };
        });
        if (!i) for (let j = 0; j < turn; j++) corners.unshift(corners.pop());
        return { id: i+1, aspectRatio: 1, corners, originalCorners: corners,
          role: ['top','front', sign > 0 ? 'right' : 'left'][i], elements: [createFittedCanvasElement(media, 1)] };
      });
      const fit = fitBox(boards, W, H);
      assert.ok(fit.measured);
      assert.deepEqual(fit.turns, [turn,0,0]);
      const near = (actual, expected) => assert.ok(Math.abs(actual/expected-1) < (noise ? .05 : .001),
        'Expected ' + expected + ', got ' + actual);
      near(fit.width/fit.height, width/height);
      near(fit.depth/fit.height, depth/height);
      const calibrated = calibrateBox(boards, W, H);
      const net = computeFlatNet(calibrated, W, H);
      const [front, top, side] = net.faces;
      near(front.width/front.height, width/height);
      near(top.width/top.height, width/depth);
      near(side.width/side.height, depth/height);
      assert.equal(side.x === 0, sign === -1);
      for (const board of calibrated) {
        const el = board.elements[0];
        near(el.width*board.aspectRatio/el.height, 1.5);
        assert.deepEqual(turnUv(...turnUv(.25, .75, board.boxTurn), -board.boxTurn), [.25, .75]);
      }
      const shared = shareArtwork({ surfaces: calibrated }, { surfaces: boards });
      assert.deepEqual(shared.surfaces.map(b => b.aspectRatio), calibrated.map(b => b.aspectRatio));
      assert.deepEqual(shared.surfaces.map(b => b.elements), calibrated.map(b => b.elements));
      assert.deepEqual(calibrateBox(calibrated, W, H), calibrated);
      const edited = calibrated.map(s => ({ ...s, corners: s.corners.map(p => ({ x: p.x+.02, y: p.y-.01 })) }));
      assert.deepEqual(fitBox(edited, W, H), fit);
      assert.equal(fitBox(boards.slice(0, 2), W, H).measured, false);
      assert.equal(fitBox(boards.map(b => ({ ...b, originalCorners: [] })), W, H).measured, false);
    }
  }
  const patch = (object, product, role, copyOf = 0) => ({
    object,
    product,
    role,
    copyOf,
    description: role,
    corners: [
      [0, 0],
      [450, 0],
      [450, 900],
      [0, 900],
    ],
    shape: 'plane',
  });
  const analyze = (placements) =>
    normalizeAnalysis({ geometryMode: 'multi_face_3d', material: 'matte_paper', placements });
  const rigid = analyze(['top', 'front', 'right'].map((role) => patch(1, 'box', role, 1)));
  assert.deepEqual(artworkGroups(rigid.placements), [[0], [1], [2]]);
  const mixed = analyze([
    patch(1, 'phone', 'screen'),
    patch(2, 'laptop', 'screen', 1),
    patch(3, 'phone', 'screen', 1),
    patch(4, 'book', 'page-left'),
    patch(4, 'book', 'page-right', 4),
  ]);
  assert.deepEqual(artworkGroups(mixed.placements), [[0, 2], [1], [3], [4]]);
  assert.equal(mixed.placements[1].material, 'glass_screen');
  assert.equal(mixed.placements[3].shape, 'fold');
  assert.throws(() => analyze(Array(MAX_PLACEMENTS + 1).fill(patch(1, 'card', 'front'))), /Too many/);
  assert.throws(() => analyze([]), /Incomplete/);
  const colorMap = new Uint8Array(4 * 33 * 16);
  for (let i = 0; i < 33 * 16; i++) colorMap.set([...(colors[i >> 4] ?? [255, 255, 255]), 255], i * 4);
  const decoded = decodeRegions(colorMap, 32);
  for (let i = 0; i < 32; i++) assert.equal(decoded.labels[16 * i], i + 1);
  assert.equal(decoded.blocked.at(-1), 1);
  assert.equal(decoded.labels.at(-1), 0);
  assert.equal(depthCoordinate(255, 180, 0), 435 / 1785);
  const depthMap = decodeDepth(Uint8Array.of(255, 128, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255));
  assert.ok(depthMap[0] > depthMap[4] && depthMap[4] > depthMap[8]);
  assert.equal(decodeNormals(Uint8Array.of(0, 128, 128, 255))[0], 255);
  const pages = ['page-left', 'page-right'].map((role, i) => ({
    role,
    id: i + 1,
    artworkKey: 'book-' + role,
    aspectRatio: 0.7,
    bbox: [0, 0, 1, 1],
    elements: [],
    placements: [{ object: 1, bbox: [0, 0, 1, 1] }],
  }));
  assert.equal(computeFlatNet(pages, 1400, 1000).faces[1].x, 700);
  const joined = pageLayout(pages, 0);
  assert.equal(joined.length, 1);
  assert.deepEqual(joined[0].placements[1].interval, [0.5, 1]);
  assert.deepEqual(
    pageLayout(joined, 0).map((s) => s.artworkKey),
    ['book-page-left', 'book-page-right']
  );

  // The original alpha is the authority, including low-opacity edge pixels,
  // holes and narrow touching faces. Geometry must never snap it to the bezel.
  const native = new Uint8Array(256 * 4);
  const aiIds = new Uint8Array(256);
  const blocked = new Uint8Array(256);
  for (let y = 2; y < 14; y++) {
    for (let x = 2; x < 14; x++) {
      const i = 16 * y + x;
      if (x >= 5 && x <= 10 && y >= 4 && y <= 6) { blocked[i] = 1; continue; }
      native[i * 4 + 3] = x === 2 ? y : x === 13 ? 172 : 255;
      if (x > 2) aiIds[i] = x < 8 ? 1 : 2;
    }
  }
  const mapped = readPrintMask(native, aiIds, blocked, 16, 2);
  const sorted = packPlacementMask(mapped.owners, mapped.alpha, Uint8Array.of(0, 2, 1));
  assert.deepEqual(sorted.filter((v, i) => i % 4 === 3), native.filter((v, i) => i % 4 === 3));
  assert.equal(placementIndex(sorted[(16 * 8 + 2) * 4 + 1]), 1);
  assert.equal(placementIndex(sorted[(16 * 8 + 10) * 4 + 1]), 0);
  assert.throws(() => readPrintMask(native.map(() => 255), aiIds, blocked, 16, 2), /mask/);
  const missingCamera = native.slice();
  blocked.forEach((v, i) => { if (v) missingCamera[i * 4 + 3] = 255; });
  assert.throws(() => readPrintMask(missingCamera, aiIds, blocked, 16, 2), /obstruction/);
  for (const value of [1, 96, 255]) {
    const speck = native.slice();
    speck[3] = value;
    const cleaned = readPrintMask(speck, aiIds, blocked, 16, 2);
    assert.deepEqual(cleaned, mapped);
    assert.equal(speck[3], value);
  }
  const detached = native.slice();
  detached[3] = detached[7] = 255;
  assert.throws(() => readPrintMask(detached, aiIds, blocked, 16, 2), UnassignedMaskArea);
  const missingFace = native.slice();
  aiIds.forEach((id, i) => { if (id === 2) missingFace[i * 4 + 3] = 0; });
  assert.throws(() => readPrintMask(missingFace, aiIds, blocked, 16, 2),
    e => !(e instanceof UnassignedMaskArea) && /does not match/.test(e.message));
  const rgbOnly = Uint8Array.of(0,0,0,255, 95,0,0,255, 255,0,0,255, 255,192,192,255, 255,255,255,255);
  assert.deepEqual([...readSavedRegionMask(rgbOnly, new Uint8Array(5), 1).alpha], [0,95,255,63,0]);

  const width = 720,
    height = 200,
    count = 6,
    span = width / count;
  const labels = new Uint8Array(width * height);
  const patches = Array.from({ length: count }, (_, i) => {
    // The first region extends past the image boundary. Its complete design starts off-camera.
    const a = i === 0 ? -0.1 : i / count,
      b = (i + 1) / count,
      w = b - a;
    return {
      hint: { object: i < 3 ? 1 : i - 1, shape: i === 3 ? 'fold' : i === 4 ? 'cylinder' : 'plane', aspect: 0.75 },
      h: [w, 0, a, 0, 0.8, 0.1, 0, 0, 1],
      invH: [1 / w, 0, -a / w, 0, 1.25, -0.125, 0, 0, 1],
      corners: [
        { x: a, y: 0.1 },
        { x: b, y: 0.1 },
        { x: b, y: 0.9 },
        { x: a, y: 0.9 },
      ],
    };
  });
  for (let x = 0; x < width; x++) {
    const i = Math.floor(x / span);
    const dy = i === 3 ? Math.round(12 * Math.sin((Math.PI * (x % span)) / span)) : 0;
    for (let y = 20 + dy; y < 180 + dy; y++) {
      if (i === 1 && Math.abs(x - 180) < 10 && Math.abs(y - 90) < 30) continue;
      labels[y * width + x] = i + 1;
    }
  }
  const allWhite = new Uint8Array(width * height * 4).fill(255);
  const frontmost = partitionPlacements(allWhite, [patches[0], patches[0], patches[1]], width, height);
  assert.equal(frontmost[100 * width + 30], 2);
  assert.equal(frontmost[100 * width + 130], 3);
  assert.equal(frontmost[100 * width + 380], 0);
  const surface = buildPlacementSurface({ labels, patches }, width, height);
  assert.equal(surface.artworkKey, 'primary');
  assert.equal(surface.placements.length, count);
  assert.equal(surface.placements[0].bbox[0], 0);
  assert.equal(surface.placements[0].corners[0].x, -0.1);
  assert.equal(meshAtlas(surface.placements).data.length, GRID * GRID * 2 * count);
  const alpha = labels.map((x) => (x ? 255 : 0));
  const mask = packPlacementMask(labels, alpha);
  assert.equal(mask[4 * (90 * width + 180) + 3], 0);
  for (let i = 0; i < width; i++) {
    const offset = 4 * (90 * width + i);
    if (mask[offset + 3]) assert.equal(placementIndex(mask[offset + 1]), Math.floor(i / span));
  }
  const ids = Uint8Array.from({ length: MAX_PLACEMENTS }, (_, i) => i + 1);
  const packed = packPlacementMask(
    ids,
    ids.map(() => 255)
  );
  ids.forEach((id, i) => assert.equal(placementIndex(packed[i * 4 + 1]), id - 1));

  const normals = new Uint8Array(width * height * 4);
  const depth = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const x = i % width;
    normals.set([x > 390 && x < 420 ? 195 : 128, 128, 240, 255], i * 4);
    depth[i * 4] = x > 425 && x < 457 ? 40 + 12 * Math.sin(x / 4) : 40;
  }
  const build = (n, d) => buildPlacementSurface({ labels, patches }, width, height, n, d).placements[3].mesh;
  assert.notDeepEqual(build(normals, depth), build(normals));
  assert.notDeepEqual(build(normals, depth), build(undefined, depth));
  const settings = { displacementStrength: 1, wrapOffsetU: 0.07, wrapSpan: 0.86 };
  const fold = surface.placements[3];
  assert.ok(warpUv(fold, settings, 0.5, 0.5).y < 0.45);
  assert.equal(warpUv(fold, { ...settings, displacementStrength: 0 }, 0.5, 0.5).y, 0.5);
  const view = photoView(width, height, [0.02, 0.04, 0.93, 0.91], 0.5);
  const scene = { surfaces: [surface], layers: {}, geometryMode: 'irregular', compositing: settings };
  for (const [i, p] of surface.placements.entries()) {
    const proj = artworkProjection(scene, surface, view, i);
    for (const x of [0.15, 0.3, 0.52, 0.75, 0.85])
      for (const y of [0.14, 0.55, 0.81]) {
        const uv = warpUv(p, settings, x, y),
          flat = unwarpUv(p, settings, uv.x, uv.y);
        assert.ok(Math.hypot(flat.x - x, flat.y - y) < 0.001);
        const screen = proj.project(x, y),
          pick = proj.toUV(view.toMaster(screen.x, screen.y));
        assert.ok(Math.hypot(pick.x - x, pick.y - y) < 0.001);
      }
  }
  const shared = shareArtwork(scene, {
    surfaces: [{ artworkKey: 'primary', elements: [{ id: 'art' }], aspectRatio: 0.8 }],
  });
  assert.equal(shared.surfaces[0].elements[0].id, 'art');
  assert.equal(shared.surfaces[0].placements, surface.placements);
  console.log('Placement geometry, masking, projection and sharing passed.');
} finally {
  await vite.close();
}
