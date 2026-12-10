import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

export async function buildSandboxAssets() {
  const require = createRequire(import.meta.url);
  const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const outDir = path.join(appDir, 'src', 'generated');
  const stubPath = path.join(appDir, 'src', 'stubs', 'empty.ts');

  mkdirSync(outDir, { recursive: true });

  const planegcsWasmPath = require.resolve('@salusoft89/planegcs/dist/planegcs_dist/planegcs.wasm');
  copyFileSync(planegcsWasmPath, path.join(outDir, 'planegcs.bin'));
  copyFileSync(planegcsWasmPath, path.join(outDir, 'planegcs.wasm'));

  const resvgWasmPath = require.resolve('@resvg/resvg-wasm/index_bg.wasm');
  copyFileSync(resvgWasmPath, path.join(outDir, 'resvg.wasm'));

  const result = await build({
    entryPoints: [path.join(appDir, 'src', 'sandboxEntry.ts')],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: true,
    conditions: ['workerd', 'worker', 'browser', 'import', 'default'],
    external: ['./planegcs.wasm', './user-script.js'],
    define: {
      'process.env.NODE_ENV': '"production"',
    },
    alias: {
      '@salusoft89/planegcs/dist/planegcs_dist/planegcs.wasm?url': stubPath,
      'occt-import-js': stubPath,
      'manifold-3d/manifold': stubPath,
      'node:module': stubPath,
    },
  });

  const output = result.outputFiles[0];
  if (!output) throw new Error('Failed to bundle dynamic worker sandbox entry.');
  writeFileSync(path.join(outDir, 'sandbox-worker.txt'), output.text, 'utf8');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildSandboxAssets();
}
