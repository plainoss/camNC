import { createPlateDocument } from '@wbcnc/cad';
import { describe, expect, it, vi } from 'vitest';
import {
  applyPendingSketchValues,
  commitNormalizedDocument,
  currentSketchDimension,
  initialStudioMode,
  physicalInstanceCount,
  sketchGridStep,
} from './editorModel';
import { cadSession } from './session';

describe('editorModel helpers', () => {
  it('commits normalized documents and advances revision', () => {
    const doc = createPlateDocument();
    const session = cadSession(doc);
    const renamed = { ...doc, name: 'Cabinet Side' };
    const committed = commitNormalizedDocument(session, renamed);
    expect(committed.name).toBe('Cabinet Side');
    expect(committed.revision).toBe(doc.revision + 1);
  });

  it('computes grid spacing, instance count, and active dimension', () => {
    expect(sketchGridStep(200)).toBe(10);
    expect(sketchGridStep(5)).toBe(1);
    expect(physicalInstanceCount([{ copies: [{ id: 'c1' }, { id: 'c2' }] }, {}])).toBe(4);
    const doc = createPlateDocument();
    const part = doc.parts[0]!;
    const first = part.sketch.constraints[0]!;
    expect(currentSketchDimension(part.sketch, first.id, { id: first.id, value: 99 })).toEqual({ id: first.id, value: 99 });
    expect(currentSketchDimension(part.sketch, first.id, null)).toBe(first);
  });

  it('short-circuits pending sketch value application on the first error', () => {
    const applyCreationValue = vi.fn(() => null);
    const result = applyPendingSketchValues({
      acceptCornerPreview: () => null,
      acceptOffset: () => 'Invalid offset',
      applyDimensionValue: () => null,
      applyConicRho: () => null,
      applyCreationValue,
    });
    expect(result).toBe('Invalid offset');
    expect(applyCreationValue).not.toHaveBeenCalled();
  });

  it('derives initial workspace and part 3D flags', () => {
    expect(initialStudioMode({ startIn3D: true, faceSketch: false, blankDesign: true, hasAnyOutline: false })).toEqual({
      startsBlank: true,
      showWorkspace: true,
      show3D: false,
    });
    expect(initialStudioMode({ startIn3D: 'part', faceSketch: false, blankDesign: false, hasAnyOutline: true })).toEqual({
      startsBlank: false,
      showWorkspace: false,
      show3D: true,
    });
  });
});
