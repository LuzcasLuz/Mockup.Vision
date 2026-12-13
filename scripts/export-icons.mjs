import { mkdir, writeFile } from 'node:fs/promises';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

// Render the same SVGs as the application without launching a browser or a listener.
const server = await createServer({
  configFile: false,
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true },
  esbuild: { jsx: 'automatic' },
});

try {
  const { Icon } = await server.ssrLoadModule('/src/components/Icons.tsx');
  const { glyphs } = await server.ssrLoadModule('/src/design/icons.tsx');
  const output = new URL('../output/icons/', import.meta.url);
  await mkdir(output, { recursive: true });
  for (const name of Object.keys(glyphs)) {
    const svg = renderToStaticMarkup(createElement(Icon, { name, size: 'standalone' }))
      .replace(/ (?:data-icon|aria-hidden|focusable|class)="[^"]*"/g, '');
    await writeFile(new URL(name + '.svg', output), svg + '\n');
  }
  console.log(`Exported ${Object.keys(glyphs).length} SVG icons to output/icons/`);
} finally {
  await server.close();
}
