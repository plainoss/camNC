import { readFileSync } from 'node:fs';
import { loadStep, planBoard, readGcode } from '@wbcnc/cam';
import { beforeAll, describe, expect, it } from 'vitest';
import { boardRequest, instancesOf, nestBoard, reconcileBoards, type BoardV1 } from './boards';
import type { BoardRequest, ModelImport } from './camTypes';
import { modelOfBodies, partSource, type ModelEntry } from './importedModel';

const kBit = 3.175;
const yieldToVitest = () => new Promise<void>(resolve => setTimeout(resolve, 0));

async function loadFixture(fileName: string): Promise<{ model: ModelImport; entries: Map<string, ModelEntry> }> {
  const bytes = readFileSync(new URL(`../../../../packages/cam/test/fixtures/${fileName}`, import.meta.url));
  const { bodies, readMs } = await loadStep(new Uint8Array(bytes));
  await yieldToVitest();
  const result = modelOfBodies(bodies, readMs);
  await yieldToVitest();
  return result;
}

describe('programs for boards lying askew', () => {
  const settings = {};
  const moves = (gcode: string) => readGcode(gcode).filter(m => !m.rapid);

  function request(model: ModelImport, change: (b: BoardV1) => BoardV1): BoardRequest {
    const instances = instancesOf(model.parts, () => true);
    const boards = reconcileBoards(undefined, instances, 'oak').map(change);
    const board = boards.find(b => b.name === 'A')!;
    return boardRequest(board, nestBoard(board, instances, kBit), instances, {});
  }

  let shelf: { model: ModelImport; entries: Map<string, ModelEntry> };
  let box: { model: ModelImport; entries: Map<string, ModelEntry> };

  beforeAll(async () => {
    shelf = await loadFixture('kinderregal-eiche.step');
    box = await loadFixture('besteckkasten.step');
  }, 120_000);

  it('pass the checks when turned: side A and the guided programs, each against the turned rectangle', async () => {
    const straight = request(shelf.model, b => ({ ...b, guidedTabs: true }));
    await yieldToVitest();
    const turned = planBoard({ ...straight, rotationDeg: 10 }, settings, partSource(shelf.entries));
    expect(turned.safety).toEqual([]);
    expect(turned.programs[0].timing).toMatchObject({ profileId: 'lowrider-v4-reference', profileProvenance: 'reference' });
    expect(turned.programs[0].timeMin).toBe(turned.programs[0].timing!.estimatedAutomaticSeconds / 60);
    expect(turned.programs[0].timing!.manualPauseCount).toBeGreaterThan(0);
    expect(turned.programs[0].timing!.motionEstimateSeconds).toBeGreaterThanOrEqual(turned.programs[0].timing!.motionLowerBoundSeconds);
    expect(turned.programs[0].gcode).toContain(`(Plan: ${turned.programs[0].setup!.planFingerprint})`);
    expect(turned.programs[0].setupSheet).toContain('Z0: stock bottom');
    for (const release of turned.release ?? []) {
      expect(release.gcode).toContain(`(Plan: ${release.setup!.planFingerprint})`);
      expect(release.setup!.accuracy).toBeDefined();
      const footprint = release.setup!.blankFootprint!.flat();
      expect(Math.min(...footprint.map(point => point[0]))).toBeLessThan(0);
    }
    expect(turned.release?.length).toBeGreaterThan(0);
    for (const r of turned.release!) expect(r.safety).toEqual([]);
    await yieldToVitest();
    // It really is turned: the program reaches past the straight board, the check above would have failed on it.
    const flat = planBoard(straight, settings, partSource(shelf.entries));
    const reach = (g: string) => Math.max(...moves(g).map(m => m.to[1]));
    expect(reach(turned.programs[0].gcode)).toBeGreaterThan(reach(flat.programs[0].gcode) + 5);
  }, 120_000);

  it('side B lies at its own angle when corrected, and what runs turned over goes with it; side A stays', async () => {
    const straight = request(box.model, b => ({ ...b, flip: 'camera', guidedTabs: true }) as BoardV1);
    await yieldToVitest();
    const asA = planBoard({ ...straight, rotationDeg: 1 }, settings, partSource(box.entries));
    expect(asA.sideB).toBeTruthy();
    await yieldToVitest();
    const corrected = planBoard({ ...straight, rotationDeg: 1, sideBRotationDeg: 3 }, settings, partSource(box.entries));
    expect(corrected.programs.map(p => p.gcode)).toEqual(asA.programs.map(p => p.gcode));
    expect(corrected.sideB!.programs[0].gcode).not.toBe(asA.sideB!.programs[0].gcode);
    expect(corrected.sideB!.safety).toEqual([]);
    expect(corrected.release?.length).toBeGreaterThan(0);
    for (const r of corrected.release!) {
      expect(r.turned).toBe(true);
      expect(r.safety).toEqual([]);
      expect(r.gcode).not.toBe(asA.release!.find(x => x.kind === r.kind)!.gcode);
    }
    await yieldToVitest();
    // Unset: side B as side A. Set to what side A has: the same programs.
    const same = planBoard({ ...straight, rotationDeg: 1, sideBRotationDeg: 1 }, settings, partSource(box.entries));
    expect(same.sideB!.programs[0].gcode).toBe(asA.sideB!.programs[0].gcode);
  }, 120_000);
});
