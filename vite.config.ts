import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  worker: {
    format: 'es',
  },
  server: {
    port: 5173,
    fs: {
      deny: ['.env', '.env.*', '*.{crt,pem,key,p12}', '**/.git/**', '**/private/**', '**/output/**', '**/.playwright-cli/**', '**/.npmrc'],
    },
    // Builds, local renders and browser captures must not reload an open project.
    watch: { ignored: ['**/dist/**', '**/*.tsbuildinfo', '**/output/**', '**/private/**', '**/.playwright-cli/**'] },
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'credentialless',
    },
  },
  preview: {
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'credentialless',
    },
  },
  build: {
    target: 'es2022',
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks: {
          three: ['three'],
          motion: ['motion'],
        },
      },
    },
  },
});
