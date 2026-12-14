// The installer copies only skills/mockup-vision. Build its offline renderer from the same
// reviewed engine and WebAssembly binary as the browser editor.
import { build } from 'vite';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const root = fileURLToPath(new URL('../', import.meta.url));
const target = join(root, 'skills/mockup-vision/assets');
const check = process.argv.includes('--check');
const output = await build({
  root, configFile: false, envDir: false, publicDir: false, logLevel: 'error',
  worker: { rollupOptions: { output: { entryFileNames: 'workers/[name].js' } } },
  build: {
    target: 'es2022', write: false, modulePreload: false,
    rollupOptions: {
      input: join(root, 'skills/renderer.mjs'),
      preserveEntrySignatures: 'strict',
      output: { entryFileNames: 'renderer.js', chunkFileNames: '[name].js' },
    },
  },
});

function emit(name, data) {
  const path = join(target, name);
  if (check) {
    if (!readFileSync(path).equals(Buffer.from(data))) throw Error('Rebuild skill asset ' + name);
  } else {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data);
  }
}

for (const file of output.output) emit('renderer/' + file.fileName, file.code ?? file.source);
emit('renderer/wasm/mockup_core.wasm', readFileSync(join(root, 'public/wasm/mockup_core.wasm')));
for (const file of ['LICENSE', 'NOTICE', 'public/RUST-NOTICES.html', 'public/THIRD-PARTY-NOTICES.txt']) {
  const text = readFileSync(join(root, file), 'utf8').replace(/[ \t]+$/gm, '');
  emit(file.replace('public/', ''), text);
}
console.log(check ? 'Verified installed renderer assets.' : 'Built the standalone Mockup Vision skill.');
