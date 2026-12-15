import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { opencvStaticPlugin } from '@wbcnc/load-opencv/vite';
import { cadSandboxPlugin } from './cadSandboxPlugin';
import { BalancedBrowserSequencer } from './vitest.browser-sequencer';
import nodeFiles from './vitest.node-files.json';
import TimingReporter from '../../scripts/test-timings.mjs';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { searchForWorkspaceRoot } from 'vite';
import { nodePolyfills } from 'vite-plugin-node-polyfills';
import { defineConfig, type ViteUserConfig } from 'vitest/config';

// Self-hosted Fontsource font packages resolve through pnpm's global virtual store outside the workspace root.
const uiRequire = createRequire(new URL('../../packages/ui/package.json', import.meta.url));
const fontDirs = ['@fontsource-variable/roboto-flex/package.json', '@fontsource-variable/roboto-mono/package.json'].map(spec =>
  path.dirname(realpathSync(uiRequire.resolve(spec)))
);
export default defineConfig({
  // Vitest 3 still types plugins against Vite 7. Drop the cast with Vitest 4.
  // Tailwind: layout tests import the app's CSS (src/style.css).
  // resolve.alias below covers @, so vite-tsconfig-paths is unnecessary (and avoids scanning unrelated workspace tsconfigs).
  plugins: [
    cadSandboxPlugin(),
    opencvStaticPlugin(),
    react({
      babel: {
        plugins: [['module:@preact/signals-react-transform']],
      },
    }),
    tailwindcss(),
    nodePolyfills(),
  ] as unknown as ViteUserConfig['plugins'],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      // Babel's signals transform injects this into shared workspace UI components (e.g. packages/ui) that don't declare it.
      '@preact/signals-react/runtime': fileURLToPath(import.meta.resolve('@preact/signals-react/runtime')),
    },
  },
  optimizeDeps: {
    include: [
      // Pre-bundle common route, state, and UI dependencies so parallel browser workers do not stall on cold optimization.
      'three',
      'three/addons',
      'lucide-react',
      '@tanstack/react-query',
      '@tanstack/react-router',
      '@tanstack/zod-adapter',
      'zod',
      'comlink',
      'zustand',
      'zustand/middleware',
      'zustand/middleware/immer',
      'immer',
      '@testing-library/react',
      '@wbcnc/ui > @radix-ui/react-switch',
      '@wbcnc/ui > @radix-ui/react-checkbox',
      '@hookform/resolvers/zod',
      '@preact/signals-react',
      '@preact/signals-react/runtime',
      '@radix-ui/react-collapsible',
      '@radix-ui/react-separator',
      '@radix-ui/react-slot',
      '@radix-ui/react-tooltip',
      'class-variance-authority',
      'clsx',
      'gcode-toolpath',
      'loglevel',
      'react-error-boundary',
      'react-hook-form',
      'superjson',
      'tailwind-merge',
      'yaml',
      // The curve-tracing worker must not trigger a dependency reload during a browser test.
      'imagetracerjs',
      'vite-plugin-node-polyfills/shims/buffer',
      'vite-plugin-node-polyfills/shims/global',
      'vite-plugin-node-polyfills/shims/process',
      'react-timeago-i18n',
      '@radix-ui/react-tabs',
      'react-hotkeys-hook',
      '@wbcnc/ui > @radix-ui/react-popover',
      '@wbcnc/ui > @radix-ui/react-dropdown-menu',
      // Include lazy UI and renderer imports before browser test pages begin.
      '@radix-ui/react-dialog',
      '@wbcnc/ui > @radix-ui/react-select',
      '@wbcnc/ui > @radix-ui/react-slider',
      '@radix-ui/react-label',
      '@react-three/fiber',
      '@react-three/drei',
      'occt-import-js',
      'three/examples/jsm/controls/OrbitControls.js',
      'three/examples/jsm/utils/BufferGeometryUtils.js',
      // Only a dependency of @wbcnc/cam, so not resolvable from here by its bare name: unresolved, Vite discovers it
      // mid-run and reloads the page, failing whichever test file is running.
      '@wbcnc/cam > clipper2-ts',
      '@wbcnc/cad > @salusoft89/planegcs',
    ],
  },
  test: {
    // Root tests run these CPU-sensitive gates afterwards, without competing suites or packages.
    testNamePattern: /^(?!.*\[performance\]).*$/,
    globals: false,
    sequence: { sequencer: BalancedBrowserSequencer },
    reporters: ['default', new TimingReporter({ suite: 'browser' }), '@mergifyio/vitest'],
    // Merge-queue batches set VITEST_RETRY=1, so one flaky try no longer ejects a whole batch. The timing reporter
    // prints each test that passed only on a retry, and scripts/flaky-tests.mjs files it, so the flake stays visible.
    // Local runs, PR runs and scheduled runs retry nothing.
    retry: Number(process.env.VITEST_RETRY) || 0,
    // CAD WASM workers and WebGL simulations share the GPU/process budget with each browser test page.
    // Keep parallel coverage without flooding the renderer with one page per available CPU thread.
    maxWorkers: 4,
    // Worker tests run in workerd, see vitest.worker.config.ts.
    exclude: ['**/node_modules/**', 'worker/**', ...nodeFiles],
    setupFiles: ['src/test/isolateIndexedDb.ts', 'src/test/settledReset.ts', 'src/test/quarantine.ts'],
    // Merge-queue batches list the tests with an open flaky-test issue here (scripts/test-quarantine.mjs), and
    // src/test/quarantine.ts skips them, or with VITEST_QUARANTINE_ONLY runs only them. Every other run gets an empty
    // list.
    provide: {
      quarantine: JSON.parse(process.env.VITEST_QUARANTINE || '[]'),
      quarantineOnly: Boolean(process.env.VITEST_QUARANTINE_ONLY),
    },
    // environment: 'jsdom',
    // opencv tests don't seem to work with jsdom as setup right now.
    browser: {
      screenshotFailures: false,
      enabled: true,
      headless: true,
      provider: 'playwright',
      // Mock keychain: otherwise macOS asks for "Chromium Safe Storage" access on every run.
      instances: [{ browser: 'chromium', launch: { args: ['--use-mock-keychain', '--password-store=basic'] } }],
    },
  },

  server: {
    fs: { allow: [searchForWorkspaceRoot(process.cwd()), ...fontDirs] },
    preTransformRequests: false,
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
  },
});
