import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { opencvStaticPlugin } from '@wbcnc/load-opencv/vite';
import { cadSandboxPlugin } from './cadSandboxPlugin';
import tailwindcss from '@tailwindcss/vite';
import { TanStackRouterVite } from '@tanstack/router-plugin/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, PluginOption, searchForWorkspaceRoot } from 'vite';
import checker from 'vite-plugin-checker';
// import { viteSingleFile } from 'vite-plugin-singlefile';
import devtoolsJson from 'vite-plugin-devtools-json';
import { nodePolyfills } from 'vite-plugin-node-polyfills';
import tsconfigPaths from 'vite-tsconfig-paths';

const ReactCompilerConfig = {
  target: '19',
};

// Colocated browser tests and their fixture are not routes; otherwise the router dumps their source as warnings.
export const routeFileIgnorePattern = '(?:\\.(?:test|spec)|TestFixture)\\.[cm]?[jt]sx?$';

// Self-hosted Fontsource font packages resolve through pnpm's global virtual store outside the workspace root.
const uiRequire = createRequire(new URL('../../packages/ui/package.json', import.meta.url));
const fontDirs = ['@fontsource-variable/roboto-flex/package.json', '@fontsource-variable/roboto-mono/package.json'].map(spec =>
  path.dirname(realpathSync(uiRequire.resolve(spec)))
);

// https://vitejs.dev/config/
export default defineConfig(({ command }) => {
  const plugins: PluginOption[] = [
    devtoolsJson(),
    cadSandboxPlugin(),
    opencvStaticPlugin(),

    tsconfigPaths(),
    TanStackRouterVite({
      target: 'react',
      autoCodeSplitting: true,
      routeFileIgnorePattern,
      // A spec run's server reads the committed route tree and never writes it: two servers in one checkout regenerating
      // it in turn reload every open page in a loop.
      enableRouteGeneration: !process.env.CAMNC_SPEC_SERVER,
    }),
    react({
      babel: {
        plugins: [['babel-plugin-react-compiler', ReactCompilerConfig], ['module:@preact/signals-react-transform']],
      },
    }),
    tailwindcss(),
    nodePolyfills({
      // For gstream-parser
      include: ['stream', '_stream_transform', 'util'],
      protocolImports: false,
      globals: {
        // Vite 8's Rolldown dep optimizer no longer injects the process shim on its own,
        // and util/readable-stream (via gcode-toolpath) read process in dev.
        process: 'dev',
      },
    }),
  ];
  // Type errors show in dev; builds skip it since CI runs check-types, and so do servers only automation looks at.
  if (command === 'serve' && !process.env.CAMNC_SKIP_TYPECHECK) {
    plugins.push(
      checker({
        typescript: true,
        // eslint: {
        //   lintCommand: 'eslint "./src/**/*.{ts,tsx}"',
        // },
      })
    );
  }
  // if (command !== 'serve') plugins.push(viteSingleFile());
  return {
    build: {
      // needed for next-qrcode
      commonjsOptions: { transformMixedEsModules: true },
    },
    plugins,
    resolve: {
      alias: {
        // The polyfill plugin injects these imports into dependencies too, and a dependency in pnpm's global virtual
        // store can't resolve a package it doesn't declare, so point them at camNC's own copy.
        ...Object.fromEntries(
          ['buffer', 'global', 'process'].map(shim => {
            const id = `vite-plugin-node-polyfills/shims/${shim}`;
            return [id, fileURLToPath(import.meta.resolve(id))];
          })
        ),
        // Babel's signals transform injects this into shared workspace UI components (e.g. packages/ui) that don't declare it.
        '@preact/signals-react/runtime': fileURLToPath(import.meta.resolve('@preact/signals-react/runtime')),
      },
    },
    optimizeDeps: {
      // These plugin-injected/lazy imports escape the initial crawl. Discovering
      // them during a sketch forces a reload and invalidates in-flight previews.
      include: [
        'vite-plugin-node-polyfills/shims/buffer',
        'vite-plugin-node-polyfills/shims/global',
        'vite-plugin-node-polyfills/shims/process',
        '@preact/signals-react/runtime',
        'occt-import-js',
        '@wbcnc/cad > @salusoft89/planegcs',
      ],
    },
    // Production headers are in public/_headers. Shared by dev and preview so SharedArrayBuffer/WASM workers run under `vite preview`.
    server: {
      // Allow serving self-hosted Fontsource .woff2 files from pnpm's global virtual store in dev.
      fs: { allow: [searchForWorkspaceRoot(process.cwd()), ...fontDirs] },
      // Settings API, run it with `pnpm dev:api`.
      proxy: { '/api': 'http://localhost:8787' },
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      },
      // A spec run's server doesn't reload its pages for the route tree that another dev server in the checkout rewrites.
      ...(process.env.CAMNC_SPEC_SERVER && { watch: { ignored: ['**/src/routeTree.gen.ts'] } }),
    },
    preview: {
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      },
    },
  };
});
