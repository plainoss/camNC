import { useSyncExternalStore } from 'react';
import type { CadDocument, CadDrawnOn } from '@wbcnc/cad';

/**
 * An open sketch whose plane was cleared, waiting for another: the next plane picked in the Feature list goes to it
 * rather than being selected. One sketch is open at a time.
 */
type Pick = (on: CadDrawnOn['on'], datum?: string) => void;
let pending: Pick | null = null;

export const setSketchPlanePick = (pick: Pick | null) => {
  pending = pick;
};

/** The waiting sketch's pick, taken once. */
export function takeSketchPlanePick(): Pick | null {
  const pick = pending;
  pending = null;
  return pick;
}

/**
 * The design with a sketch moved onto another plane or face, its drawing as it was: a plane made to sketch on brings
 * its offset, any other starts on it. What was drawn on the sketch's own part follows it there.
 */
export function movedSketch(document: CadDocument, partId: string, on: CadDrawnOn['on'], datum?: string): CadDocument {
  const offset = (datum && document.planes?.find(plane => plane.id === datum)?.offset) || 0;
  return {
    ...document,
    revision: document.revision + 1,
    parts: document.parts.map(part => {
      if (part.id !== partId) return part;
      const { datum: _datum, offsetExpression: _expression, ...kept } = part.drawnOn ?? { on, offset };
      return { ...part, drawnOn: { ...kept, on, offset, ...(datum && { datum }) } };
    }),
  };
}

/** The open sketch whose plane is cleared, by its part, for its Feature list row to show it's missing one. */
let cleared: string | null = null;
const listeners = new Set<() => void>();
export function setSketchPlaneCleared(partId: string | null) {
  if (cleared === partId) return;
  cleared = partId;
  listeners.forEach(listener => listener());
}
export const useSketchPlaneCleared = () =>
  useSyncExternalStore(
    listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => cleared
  );
