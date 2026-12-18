import { resolve } from 'node:path';
import { defineConfig } from 'vite';

const repoRoot = resolve(import.meta.dirname, '..', '..');
const packageVersion = process.env.NAI_LUSI_AIOPS_VERSION ?? '1.0.1';
const packageDir = resolve(repoRoot, 'extensions', 'nai.lusi.aiops', packageVersion);

export default defineConfig({
  root: repoRoot,
  build: {
    outDir: packageDir,
    emptyOutDir: false,
    target: 'es2020',
    minify: false,
    sourcemap: false,
    lib: {
      entry: resolve(repoRoot, 'scripts', 'lusi-aiops', 'app.ts'),
      name: 'NaiLusiAiops',
      formats: ['iife'],
      fileName: () => 'app.js',
    },
  },
});
