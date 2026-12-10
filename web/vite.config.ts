import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const api = `http://localhost:${process.env.PORT || 4000}`;

/**
 * @rrweb/replay (2.1.7, still in 2.4.0) loses the leading dash of vendor-prefixed styles whenever a seek goes
 * through its virtual DOM: `-webkit-line-clamp: 5` becomes `webkit-line-clamp: 5`. Clamped text then shows in full,
 * cards grow, and anything the app drew at measured positions no longer lines up. Put the dash back.
 * The build fails if the code moves, so an upgrade can't silently drop the fix.
 */
function fixRrwebVendorPrefixes(): Plugin {
  const from = 'return str.replace(hyphenateRE, "-$1").toLowerCase();';
  const to = 'return str.replace(hyphenateRE, "-$1").toLowerCase().replace(/^(webkit|moz|ms)-/, "-$1-");';
  return {
    name: 'fix-rrweb-vendor-prefixes',
    enforce: 'pre',
    transform(code, id) {
      if (!/@rrweb\/replay\/dist\/replay\.js(\?|$)/.test(id)) return;
      if (!code.includes(from)) throw new Error('fixRrwebVendorPrefixes: @rrweb/replay changed; check whether the vendor prefix bug is fixed upstream.');
      return { code: code.replace(from, () => to), map: null };
    },
  };
}

export default defineConfig({
  plugins: [fixRrwebVendorPrefixes(), react(), tailwindcss()],
  server: {
    port: 5173,
    host: true,
    allowedHosts: true,
    // E2E runs set VITE_NO_HMR=1 so edits elsewhere in the repo never reload a page mid-session.
    ...(process.env.VITE_NO_HMR ? { hmr: false } : {}),
    proxy: { '/api': { target: api, changeOrigin: false }, '/probe.js': api },
  },
  // @mediapipe/face_mesh is a global script, not a module: see src/participant/faceMeshShim.ts.
  resolve: { alias: { '@mediapipe/face_mesh': fileURLToPath(new URL('./src/participant/faceMeshShim.ts', import.meta.url)) } },
  // Pre-bundled up front: discovering it lazily (eye tracking is opt-in) would reload the page mid-session.
  // @rrweb/replay is left out so fixRrwebVendorPrefixes applies in dev too (pre-bundled deps skip plugins).
  optimizeDeps: { include: ['webgazer'], exclude: ['@rrweb/replay'] },
  build: { outDir: 'dist', sourcemap: true, chunkSizeWarningLimit: 4000 },
});
