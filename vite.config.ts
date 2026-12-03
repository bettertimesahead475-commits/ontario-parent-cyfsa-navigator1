import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { execFileSync } from 'child_process';
import path from 'path';
import { defineConfig, type Plugin } from 'vite';

/**
 * On Cloudflare Pages Git builds only (CF_PAGES=1), precompile Pages Functions with the repo's pinned
 * wrangler 4 into dist/_worker.js, exactly as CI and the direct-upload release script do.
 *
 * Without this, Pages compiles /functions itself with its built-in wrangler 3.114.17, whose bundle
 * breaks unpdf ("PDF.js could not be resolved"): every PDF, even a native-text one, then falls
 * through to Gemini OCR. When dist/_worker.js exists, Pages uses it instead of /functions.
 * Local and CI builds are unchanged.
 */
function cloudflarePagesFunctionsBundle(): Plugin {
  return {
    name: 'cloudflare-pages-functions-bundle',
    apply: 'build',
    closeBundle() {
      if (process.env.CF_PAGES !== '1') return;
      const wranglerBin = path.resolve(__dirname, 'node_modules/wrangler/bin/wrangler.js');
      execFileSync(process.execPath, [
        wranglerBin, 'pages', 'functions', 'build', 'functions',
        '--outdir=dist/_worker.js',
        '--output-routes-path=dist/_routes.json',
        '--build-output-directory=dist',
        '--compatibility-date=2026-10-29',
      ], { stdio: 'inherit', cwd: __dirname });
    },
  };
}

/**
 * E2E only. With E2E_MOCK_AUTH=1 under the dev server (`vite serve`), Firebase is replaced by the synthetic-owner stub
 * in e2e/stubs. The plugin never applies to `vite build`, so production bundles cannot contain the stub.
 */
function e2eAuthStub(): Plugin {
  const stubDir = path.resolve(__dirname, 'e2e/stubs');
  return {
    name: 'e2e-auth-stub',
    apply: 'serve',
    enforce: 'pre',
    resolveId(source, importer) {
      if (process.env.E2E_MOCK_AUTH !== '1') return null;
      if (source === 'firebase/auth') return path.join(stubDir, 'firebase-auth.ts');
      const isAppFirebase = /(^|\/)utils\/firebase$/.test(source)
        || (source === './firebase' && importer !== undefined && /[\\/]utils$/.test(path.dirname(importer)));
      if (isAppFirebase) return path.join(stubDir, 'firebase-app.ts');
      return null;
    },
  };
}

export default defineConfig(() => {
  return {
    plugins: [e2eAuthStub(), react(), tailwindcss(), cloudflarePagesFunctionsBundle()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    optimizeDeps: {
      include: ['react', 'react-dom'],
    },
    build: {
      cssCodeSplit: true,
      chunkSizeWarningLimit: 800,
    },
    server: {
      hmr: process.env.DISABLE_HMR !== 'true',
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
