#!/usr/bin/env node
// Maintainer tool. Build from the original exported projects, never from public/examples.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { examples } from '../src/examples.ts';
import { computeAlphaMaskBbox } from '../src/engine/cutoutUtils.ts';
import { readProjectJson } from '../src/engine/privacy.ts';
import { encodeZip } from './zip.mjs';

const input = process.argv[2];
if (!input) throw new Error('Usage: node scripts/build-example-mockups.mjs <original-projects-directory> [example-id]');
const sharp = createRequire(import.meta.url)('sharp');
const output = path.resolve(import.meta.dirname, '../output/examples');
mkdirSync(output, { recursive: true });

// The editor writes a Finder PNG followed by a STORE ZIP with relative offsets and no comment.
function unpack(bytes) {
  const end = bytes.length - 22;
  if (bytes.readUInt32LE(end) !== 0x06054b50) throw new Error('Expected an exported project.');
  const start = end - bytes.readUInt32LE(end + 12) - bytes.readUInt32LE(end + 16);
  return { preview: bytes.subarray(0, start), files: unzipSync(bytes.subarray(start)) };
}

const json = bytes => readProjectJson(new TextDecoder().decode(bytes));
const encode = value => Buffer.from(JSON.stringify(value));
const webp = (image, quality) => sharp(image).webp({ quality, effort: 5, alphaQuality: 100 }).toBuffer();
const png = { compressionLevel: 9, adaptiveFiltering: true };

// The two original device cutouts use a different camera angle and scale from
// the photos. Trace the visible bezels around the hands and stylus. Key the
// corrections by the rejected masks so later projects keep their own cutouts.
const outlines = {
  // Phone
  c2266fa34d9ef5af5bda14487c6ee0131b4388b8db146adb2cebd21cb22f4bf8: {
    origin: '1500 900',
    path: `M430 54 Q463 10 510 38 L714 173 Q771 212 731 263 L523 538
      C484 533 468 565 444 611 Q433 632 433 657 L341 783 Q307 829 258 800
      L69 655 Q26 621 64 565 L202 374 Q229 355 231 329 Z`,
  },
  // Tablet
  c84d74cedda83d1aacc70c7f9f7eee47058c0b9e20ca890d22afbc56aa53604c: {
    origin: '500 800',
    path: `M57 141 L493 18 Q533 7 561 54 L763 379 L738 386
      Q699 400 672 421 Q668 427 680 427 L738 423 L782 412
      Q790 417 789 434 L790 452 Q793 474 814 469 L997 760
      Q1029 811 965 832 L604 986 Q572 945 548 933 L545 936 L532 929
      Q517 898 515 863 Q510 799 463 745 Q445 716 434 707
      C433 688 403 648 362 600 Q335 580 309 574
      Q280 568 269 602 L30 209 Q6 163 57 141 Z`,
  },
};

async function alignCutout(files, manifest) {
  const key = createHash('sha256').update(files['layers/object_mask.png']).digest('hex');
  const outline = outlines[key];
  if (!outline) return;
  const { masterWidth: width, masterHeight: height } = manifest;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <path transform="translate(${outline.origin}) scale(2)" fill="white" d="${outline.path}"/>
  </svg>`;
  const mask = await sharp(Buffer.from(svg)).png().toBuffer();
  const alpha = await sharp(mask).extractChannel('alpha').raw().toBuffer();
  manifest.objectBbox = computeAlphaMaskBbox(alpha, width, height);
  files['layers/object_mask.png'] = mask;
  files['perception/cutout.png'] = await sharp(files['layers/master.bin'])
    .composite([{ input: mask, blend: 'dest-in' }]).png().toBuffer();
}

async function regions(image) {
  // Only suppress near-black, white and primary-color noise inside solid regions.
  // Keep the original transitions, including fractional red coverage at edges.
  const { data, info } = await sharp(image).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const snap = value => value < 12 ? 0 : value > 243 ? 255 : value;
  for (let i = 0; i < data.length; i += 3) {
    const red = data[i] - Math.max(data[i + 1], data[i + 2]);
    if (red >= 12 && red <= 243) continue; // readSavedRegionMask uses the channel difference.
    const r = snap(data[i]), g = snap(data[i + 1]), b = snap(data[i + 2]);
    if ((r === 0 || r === 255) && (g === 0 || g === 255) && (b === 0 || b === 255)) {
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
    }
  }
  return sharp(data, { raw: info }).png(png).toBuffer();
}

async function build({ id, label }) {
  const original = readFileSync(path.join(input, label + '.mckp'));
  const { preview, files: project } = unpack(original);
  const index = json(project['project.json']);
  if (index.images.length !== 1 || index.name !== label) throw new Error('Unexpected project for ' + label);
  // A single scene can be opened directly. Avoid nesting a second archive and its previews.
  const { files } = unpack(Buffer.from(project[index.images[0].file]));
  const manifest = json(files['manifest.json']);
  const scene = json(files['scene.json']);
  await alignCutout(files, manifest);
  const entries = [];
  const add = (name, data) => entries.push({ name, data });

  // Use the outer composite, which includes artwork. The inner preview is a blank template.
  const thumb = await sharp(preview).resize({ width: 192 }).webp({ quality: 86 }).toBuffer();
  const cover = await sharp(preview).resize({ height: 256 }).png({ ...png, palette: true }).toBuffer();
  add('thumbnail.webp', await sharp(preview).resize({ height: 512 }).webp({ quality: 86 }).toBuffer());

  // Preserve native dimensions, editable geometry and the exact applied mask bytes.
  for (const [file, key, quality] of [
    ['master', 'master', 86], ['white_plate', 'whitePlate', 96], ['reflection', 'reflection', 96],
  ]) {
    const name = 'layers/' + file + '.bin';
    add(name, await webp(files[name], quality));
    manifest.layersMime[key] = 'image/webp';
  }
  for (const key of ['mask', 'object_mask', 'occlusion', 'depth']) {
    const name = 'layers/' + key + '.png';
    const image = sharp(files[name]);
    if (key === 'depth' || key === 'occlusion') image.extractChannel(0);
    add(name, await image.png(png).toBuffer());
  }
  add('perception/regions.png', await regions(files['perception/regions.png']));
  for (const key of ['normals', 'depth', 'cutout', 'white', 'black']) {
    const source = files['perception/' + key + '.png'];
    if (source) add('perception/' + key + '.webp', await webp(source, 90));
  }
  manifest.layersMime.normals = 'image/webp';
  for (const surface of scene.surfaces) {
    if (!surface.elementsMeta?.length) throw new Error('Missing artwork in ' + label);
    for (const element of surface.elementsMeta) {
      if (element.kind !== 'image') throw new Error('Expected still artwork.');
      const data = await sharp(files[element.fileName]).webp({ lossless: true }).toBuffer();
      add(element.fileName, data);
      element.mimeType = 'image/webp';
    }
  }
  add('manifest.json', encode(manifest));
  add('scene.json', encode(scene));
  const archive = Buffer.concat([cover, encodeZip(entries)]);
  writeFileSync(path.join(output, id + '.mckp'), archive);
  writeFileSync(path.join(output, id + '.webp'), thumb);
  console.log(label, original.length, '->', archive.length, 'bytes, thumbnail', thumb.length);
}

const selected = process.argv[3];
if (selected && !examples.some(({ id }) => selected === id)) throw new Error('Unknown example ' + selected);
for (const example of examples) {
  if (!selected || selected === example.id) await build(example);
}
