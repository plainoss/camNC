import { resolveExtrudeSteps, trimCadFolders, type CadDocument, type CadPart, type CadSketch } from '@wbcnc/cad';
import { commitCadSession, type CadSession } from './session';

/** Commits a CAD document change after resolving extrude steps and trimming empty folders. */
export function commitNormalizedDocument(session: CadSession, next: CadDocument): CadDocument {
  return commitCadSession(session, resolveExtrudeSteps(trimCadFolders(next)));
}

/** Major grid spacing in mm for the current sketch viewport width. */
export function sketchGridStep(viewWidth: number): number {
  return Math.max(1, 10 ** Math.floor(Math.log10(viewWidth / 20)));
}

/** Total number of physical part instances (each part plus its copies). */
export function physicalInstanceCount(parts: readonly Pick<CadPart, 'copies'>[]): number {
  return parts.reduce((count, part) => count + 1 + (part.copies?.length ?? 0), 0);
}

/** Returns the active dimension being edited (draft preview if matching, else saved constraint). */
export function currentSketchDimension<D extends { id: string }>(
  sketch: CadSketch | undefined,
  dimensionId: string | null,
  draft: D | null | undefined
) {
  if (draft && draft.id === dimensionId) return draft;
  return sketch?.constraints.find(constraint => constraint.id === dimensionId);
}

/** Commits whichever transient sketch input or preview is currently active, returning the first refusal if any. */
export function applyPendingSketchValues(actions: {
  acceptCornerPreview: () => string | null;
  acceptOffset: () => string | null;
  applyDimensionValue: () => string | null;
  applyConicRho: () => string | null;
  acceptLinearPattern?: (() => string | null) | null;
  applyCreationValue?: (() => string | null) | null;
}): string | null {
  return (
    actions.acceptCornerPreview() ||
    actions.acceptOffset() ||
    actions.applyDimensionValue() ||
    actions.applyConicRho() ||
    actions.acceptLinearPattern?.() ||
    actions.applyCreationValue?.() ||
    null
  );
}

/** Initial 2D/3D mode flags when CadEditor opens a document. */
export function initialStudioMode(options: {
  startIn3D?: boolean | 'part';
  faceSketch: boolean;
  blankDesign: boolean;
  hasAnyOutline: boolean;
}): { startsBlank: boolean; showWorkspace: boolean; show3D: boolean } {
  const startsBlank = options.startIn3D === true && !options.faceSketch && options.blankDesign;
  const showWorkspace = options.startIn3D === true && (startsBlank || options.hasAnyOutline);
  const show3D = options.startIn3D === 'part';
  return { startsBlank, showWorkspace, show3D };
}
