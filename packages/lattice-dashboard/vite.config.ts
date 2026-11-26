import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

/**
 * Embedded preview bundle for `GET /lattice/`.
 * No external origins, no source maps, self-hosted assets only.
 */
const processEnv =
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
const latticeHost = processEnv.NAI_LATTICE_QA_HOST ?? 'http://127.0.0.1:8787';


export default defineConfig({
  base: '/lattice/',
  // The canonical logo is served by the host at runtime (`/lattice/icon`).
  // Disabling template asset rewriting keeps that URL a plain root-relative
  // URL; otherwise Vite tries to resolve it as a build-time file import.
  plugins: [vue({ template: { transformAssetUrls: false } })],
  build: {
    assetsDir: 'assets',
    sourcemap: false,
    target: 'es2022',
    cssCodeSplit: false,
    modulePreload: { polyfill: false },
    rollupOptions: {
      output: {
        entryFileNames: 'assets/[name]-[hash].js',
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
      },
    },
  },
  server: {
    // Development only: the host control plane is loopback. Production serves
    // the built bundle from the host origin, so this proxy is never bundled.
    proxy: {
      '^/lattice/(api|events)': {
        target: latticeHost,
        changeOrigin: false,
      },
      '^/lattice/icon$': {
        target: latticeHost,
        changeOrigin: false,
      },
      '^/lattice/extensions/': {
        target: latticeHost,
        changeOrigin: false,
      },
    },
  },
});
