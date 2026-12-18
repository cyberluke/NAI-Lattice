import { defineConfig } from 'vitest/config';
import vue from '@vitejs/plugin-vue';

export default defineConfig({
  // The monorepo can hoist a second physical Vue copy (root npm install plus the
  // package pnpm store). Deduplicate so component refs and @vue/test-utils share
  // one reactivity instance; without this a panel can read a ref without
  // tracking it and DOM assertions see a stale render.
  resolve: {
    dedupe: ['vue', '@vue/runtime-core', '@vue/runtime-dom', '@vue/reactivity'],
  },
  // Match the production compiler: the host-served `/lattice/icon` URL must
  // stay a plain attribute, not a build-time asset import.
  plugins: [vue({ template: { transformAssetUrls: false } })],
  test: {
    environment: 'jsdom',
    setupFiles: ['./tests/setup.ts'],
    include: ['tests/**/*.test.ts'],
    restoreMocks: true,
  },
});
