#!/usr/bin/env node
// Local renderer only. Never sends files to an image provider.
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const usage = [
  'node scripts/mockup.mjs plan [analysis.json]',
  'node scripts/mockup.mjs inspect FILE [--maps DIR]',
  'node scripts/mockup.mjs export FILE --out STEM --formats psd,mckp,png [options]',
  'FILE can be .mckp or a photograph with --maps DIR containing analysis.json, regions.png and white.png.',
  'For a finished image, --formats png alone also works without maps.',
  'Options: --art BOARD=FILE (repeatable), --fit contain|cover, --template, --scene N, --all, --max PIXELS, --processed-maps, --verbose',
  'Use one or more formats, separated by commas. Numbers start at 1. Existing files are never replaced.',
].join('\n');

function readJson(path) {
  const data = JSON.parse(readFileSync(path, 'utf8'));
  if (!data || !Array.isArray(data.placements)) throw Error('Expected analysis.json with a placements array.');
  return data;
}

function positive(value) {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) throw Error('Expected a positive integer.');
  return Number(value);
}

function options() {
  const str = { type: 'string' }, flag = { type: 'boolean' };
  const { positionals: [command, file, ...extra], values: v } = parseArgs({
    allowPositionals: true, options: {
      help: flag, verbose: flag, maps: str, out: str, formats: str, scene: str, all: flag, template: flag,
      max: str, 'processed-maps': flag, fit: str, art: { ...str, multiple: true },
    },
  });
  if (v.help || !command) return;
  if (extra.length || !['plan', 'inspect', 'export'].includes(command)) throw Error(usage);
  if (command === 'plan') return { command, structure: file ? readJson(file) : undefined };
  if (!file) throw Error(usage);
  const project = /\.mckp$/i.test(file);
  const flat = !project && !v.maps && command === 'export' && v.formats === 'png' &&
    !v.art && !v.template && !v.scene && !v.all && !v['processed-maps'];
  if (project && v.maps) throw Error('Existing projects already contain their own maps.');
  if (!project && !v.maps && !flat) throw Error('A photo needs --maps DIR with analysis.json, regions.png and white.png.');
  const structure = v.maps ? readJson(join(v.maps, 'analysis.json')) : undefined;
  const mapKeys = !v.maps ? [] : ['regions', 'white', 'black', 'depth', 'normals', 'cutout'].filter(
    k => existsSync(join(v.maps, k + '.png'))
  );
  if (v.maps && (!mapKeys.includes('regions') || !mapKeys.includes('white'))) throw Error('Missing regions.png or white.png.');
  const files = [file, ...mapKeys.map(k => join(v.maps, k + '.png'))];
  const boards = [];
  for (const item of v.art || []) {
    const eq = item.indexOf('=');
    if (eq < 1 || eq === item.length - 1) throw Error('Use --art BOARD=FILE.');
    const board = positive(item.slice(0, eq));
    if (boards.includes(board)) throw Error('Specify one artwork file per board.');
    boards.push(board);
    files.push(item.slice(eq + 1));
  }
  for (const path of files) if (!statSync(path).isFile()) throw Error('Expected a regular input file.');
  if (boards.length && (v.template || v.all)) throw Error('Place artwork in one view at a time, without --template.');
  const fit = v.fit || 'contain';
  if (!['contain', 'cover'].includes(fit)) throw Error('Use contain or cover.');
  const formats = [...new Set((v.formats || '').split(','))];
  if (command === 'export') {
    if (!v.out || formats.some(f => !['psd', 'png', 'mckp'].includes(f))) throw Error(usage);
    for (const fmt of formats) {
      if (existsSync(v.out + '.' + fmt)) throw Error('Output already exists. Choose a fresh --out stem.');
    }
  }
  return {
    command, files: files.map(f => resolve(f)), structure, flat, mapKeys, boards, fit, verbose: v.verbose,
    all: v.all, scene: v.scene && positive(v.scene), template: v.template, processedMaps: v['processed-maps'],
    max: positive(v.max ?? '8192'), formats, name: v.out && basename(v.out), out: v.out && resolve(v.out),
  };
}

function playwright() {
  for (const root of [process.execPath, import.meta.url]) {
    const require = createRequire(root);
    for (const pkg of ['playwright-core', 'playwright']) {
      try { return require(pkg).chromium; }
      catch (e) { if (e.code !== 'MODULE_NOT_FOUND') throw e; }
    }
  }
  throw Error('The renderer needs Playwright and Chrome or Chromium. See references/production.md for setup.');
}

function assets() {
  const dir = fileURLToPath(new URL('../assets/renderer/', import.meta.url));
  if (!existsSync(join(dir, 'renderer.js'))) throw Error('Missing renderer. Reinstall the complete Mockup Vision skill.');
  return new Map(readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(e => e.isFile() && /\.(js|wasm)$/.test(e.name))
    .map(e => {
      const path = join(e.parentPath, e.name);
      const name = path.slice(dir.length).replaceAll('\\', '/');
      return [name, readFileSync(path)];
    }));
}

async function render({ files, out, ...job }) {
  const chromium = playwright();
  const content = assets();
  // The headless shell uses software shaders by default. Prefer the installed browser's GPU.
  const args = { headless: true, channel: 'chrome', args: ['--enable-gpu'] };
  if (process.platform === 'darwin') args.args.push('--use-angle=metal');
  const browser = await chromium.launch(args).catch(error => {
    if (!/executable doesn't exist|distribution .+ is not found/i.test(error.message)) throw error;
    return chromium.launch({ headless: true, args: ['--enable-gpu'] });
  });
  try {
    // Intercept the page, workers and WASM in memory. No HTTP server or persistent browser profile.
    const origin = 'https://mockup-vision.invalid/';
    const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: true });
    content.set('', Buffer.from('<!doctype html><meta charset="utf-8"><input type="file" multiple>'));
    await context.route('**/*', route => {
      const url = route.request().url();
      const name = url.slice(origin.length);
      if (!url.startsWith(origin) || !content.has(name)) return route.abort();
      const type = !name ? 'text/html' : name.endsWith('.wasm') ? 'application/wasm' : 'text/javascript';
      return route.fulfill({ contentType: type, body: content.get(name) });
    });
    const page = await context.newPage();
    if (job.verbose) {
      page.on('console', message => console.error(message.text()));
      page.on('pageerror', error => console.error(error.message));
    }
    await page.goto(origin);
    if (job.verbose) console.error(await page.evaluate(() => {
      const gl = new OffscreenCanvas(4, 4).getContext('webgl2');
      const info = gl?.getExtension('WEBGL_debug_renderer_info');
      return info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : 'GPU details unavailable';
    }));
    if (files) await page.locator('input').setInputFiles(files);
    const result = await page.evaluate(async job => {
      const engine = await import('/renderer.js');
      if (job.command === 'plan') return engine.plan(job.structure);
      const value = await engine.prepare(job, document.querySelector('input').files);
      if (job.command === 'inspect') return value;
      window.exportMockup = value;
    }, job);
    if (job.command !== 'export') return result;
    mkdirSync(dirname(out), { recursive: true });
    const report = {};
    for (const format of job.formats) {
      if (job.verbose) console.error('Preparing ' + format);
      const [download, info] = await Promise.all([
        page.waitForEvent('download', { timeout: 300000 }),
        page.evaluate(f => window.exportMockup(f), format),
      ]);
      const path = out + '.' + format;
      const tmp = await download.path();
      if (statSync(tmp).size !== info.bytes) throw Error('Incomplete ' + format + ' download.');
      copyFileSync(tmp, path, constants.COPYFILE_EXCL);
      report[format] = { path, ...info };
    }
    return report;
  } finally {
    await browser.close();
  }
}

try {
  const job = options();
  const result = job ? await render(job) : usage;
  console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
