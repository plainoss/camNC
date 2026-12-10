import { createPlateDocument } from '@wbcnc/cad';
import type { StepBody } from '@wbcnc/cam';
import { describe, expect, it, vi } from 'vitest';
import type { BoardRequest } from '../cam/camTypes';
import { MAX_MODELS, type CamWorkerAPI } from './cam.worker';

const worker = vi.hoisted(() => ({
  api: undefined as CamWorkerAPI | undefined,
  bodies: [] as StepBody[],
  loadSolidKernel: vi.fn<(wasm?: string) => Promise<unknown>>(),
  solveCadDocument: vi.fn<typeof import('@wbcnc/cad').solveCadDocument>(),
}));
vi.mock('comlink', () => ({
  expose: (api: CamWorkerAPI) => {
    worker.api = api;
  },
  transfer: <T>(value: T) => value,
}));
vi.mock('@wbcnc/cam', async importOriginal => {
  const actual = await importOriginal<typeof import('@wbcnc/cam')>();
  worker.loadSolidKernel.mockImplementation(actual.loadSolidKernel);
  return {
    ...actual,
    loadStep: async () => ({ bodies: worker.bodies, initMs: 0, readMs: 0 }),
    loadSolidKernel: worker.loadSolidKernel,
  };
});
vi.mock('@wbcnc/cad', async importOriginal => {
  const actual = await importOriginal<typeof import('@wbcnc/cad')>();
  worker.solveCadDocument.mockImplementation(actual.solveCadDocument);
  return {
    ...actual,
    solveCadDocument: worker.solveCadDocument,
  };
});
import './cam.worker';

/** Same-named, closed boards with identical XY tessellation but different pocket floors. */
function pocketedBoard(floor: number): StepBody {
  const rect = (x0: number, y0: number, x1: number, y1: number, z: number) => [x0, y0, z, x1, y0, z, x1, y1, z, x0, y1, z];
  const positions = Float64Array.from([
    ...rect(0, 0, 100, 80, 0),
    ...rect(0, 0, 100, 80, 8),
    ...rect(15, 10, 55, 50, 8),
    ...rect(15, 10, 55, 50, floor),
  ]);
  const indices: number[] = [];
  const face = (a: number, b: number, c: number, d: number) => indices.push(a, b, c, a, c, d);
  face(0, 3, 2, 1);
  face(12, 13, 14, 15);
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) % 4;
    face(i, j, j + 4, i + 4);
    face(i + 4, j + 4, j + 8, i + 8);
    face(i + 8, j + 8, j + 12, i + 12);
  }
  return {
    name: 'Part',
    mesh: {
      positions,
      indices: Uint32Array.from(indices),
      faceRanges: Array.from({ length: indices.length / 3 }, (_, i) => ({ first: i, last: i })),
    },
  };
}

describe('imported body meshes', () => {
  it('belong to their geometric group when same-named shallow and deep bodies are interleaved', async () => {
    worker.bodies = [pocketedBoard(5), pocketedBoard(2), pocketedBoard(5)];
    const model = await worker.api!.importModel(new Uint8Array(), 'same-named.step', 'same-named');
    expect(model.parts.map(p => p.names.length)).toEqual([2, 1]);
    expect(model.parts.map(p => p.shape.pockets.map(pocket => pocket.depth))).toEqual([[3], [6]]);
    expect(model.meshes.map(mesh => mesh.partId)).toEqual(['part-0', 'part-1', 'part-0']);
    for (const [i, mesh] of model.meshes.entries()) expect(mesh.positions).toEqual(Float32Array.from(worker.bodies[i].mesh.positions));
    // Importing a STEP/STL model must not eagerly load Manifold WASM.
    expect(worker.loadSolidKernel).not.toHaveBeenCalled();
  });

  it('lazily loads Manifold and skips duplicate solveCadDocument when preSolved is passed', async () => {
    worker.loadSolidKernel.mockClear();
    worker.solveCadDocument.mockClear();
    const doc = createPlateDocument({ width: 100, height: 60, thickness: 12 });
    const preSolved = await worker.solveCadDocument(doc);
    worker.solveCadDocument.mockClear();

    const model = await worker.api!.importDesign(doc, 'presolved-design', preSolved);
    expect(worker.loadSolidKernel).toHaveBeenCalledTimes(1);
    expect(worker.solveCadDocument).not.toHaveBeenCalled();
    expect(model.parts).toHaveLength(1);
    expect(model.parts[0]!.size).toEqual([100, 60, 12]);

    await worker.api!.importDesign(doc, 'unsolved-design');
    expect(worker.solveCadDocument).toHaveBeenCalledTimes(1);
  });

  it('bounds the cached models Map to MAX_MODELS entries by evicting the oldest', async () => {
    worker.bodies = [pocketedBoard(5)];
    for (let i = 0; i < MAX_MODELS + 1; i++) {
      await worker.api!.importModel(new Uint8Array(), `board-${i}.step`, `cache-key-${i}`);
    }
    const board: BoardRequest = {
      id: 'b',
      name: 'A',
      w: 200,
      h: 200,
      thickness: 8,
      stockTop: 8,
      holdDown: 'tabs',
      tabs: { width: 6, height: 1.5, minCount: 2 },
      parts: [{ id: 'part-0#0', partId: 'part-0', name: 'Part', x: 20, y: 20, rotated: false }],
    };
    await expect(worker.api!.generateBoard('cache-key-0', board, {})).rejects.toThrow('Open the model again: this part is not loaded.');
    await expect(worker.api!.generateBoard('cache-key-1', board, {})).resolves.toMatchObject({ ops: expect.any(Array) });
    await expect(worker.api!.generateBoard(`cache-key-${MAX_MODELS}`, board, {})).resolves.toMatchObject({ ops: expect.any(Array) });
  });
});
