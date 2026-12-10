import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { afterEach, expect, it, vi } from 'vitest';
import { createPlateDocument, updateDimension } from './document';

const require = createRequire(import.meta.url);
const wasmBytes = readFileSync(require.resolve('@salusoft89/planegcs/dist/planegcs_dist/planegcs.wasm'));

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

it('instantiates and solves from a precompiled WebAssembly.Module without fetch or fs', async () => {
  const wasmModule = await WebAssembly.compile(wasmBytes);
  const instantiateSpy = vi.spyOn(WebAssembly, 'instantiate');
  const { initializeCadSolver, solveCadDocument } = await import('./solver');

  await initializeCadSolver({ wasmModule });
  expect(instantiateSpy).toHaveBeenCalledWith(wasmModule, expect.any(Object));

  let document = createPlateDocument({ width: 100, height: 60 });
  const width = document.parts[0]!.sketch.constraints.find(constraint => constraint.label === 'Width')!;
  document = updateDimension(document, width.id, 140);
  const solved = await solveCadDocument(document);
  expect(solved.status).toBe('solved');
  expect(solved.sketches[0]?.dof).toBe(0);
});

it('rejects cleanly instead of hanging when precompiled WebAssembly.Module instantiation fails', async () => {
  const wasmModule = await WebAssembly.compile(wasmBytes);
  vi.spyOn(WebAssembly, 'instantiate').mockRejectedValueOnce(new WebAssembly.LinkError('bad imports'));
  const { initializeCadSolver } = await import('./solver');

  await expect(initializeCadSolver({ wasmModule })).rejects.toThrow('bad imports');
});
