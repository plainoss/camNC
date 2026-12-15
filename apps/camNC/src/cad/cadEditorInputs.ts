import type { KeyboardEvent } from 'react';
import { cadEditorKeyDown, type CadEditorKeyDownInput } from './cadEditorKeyDown';
import type { SketchEditorInput } from './sketchEditorInput';
import { studioKeyActions } from './studioKeyActions';

/** Forwards CadEditor keyboard events with the active sketch and studio state. */
export function dispatchCadEditorKeyDown(
  sketchInput: SketchEditorInput,
  extra: Omit<CadEditorKeyDownInput, keyof SketchEditorInput | keyof ReturnType<typeof studioKeyActions>> & {
    featureShown: Parameters<typeof studioKeyActions>[1];
    setFeatureVisibility: Parameters<typeof studioKeyActions>[2];
    setRolledTo: Parameters<typeof studioKeyActions>[3];
  },
  event: KeyboardEvent<HTMLDivElement>
) {
  const { featureShown, setFeatureVisibility, setRolledTo, ...rest } = extra;
  return cadEditorKeyDown(
    {
      ...sketchInput,
      ...rest,
      ...studioKeyActions(sketchInput.documentRef, featureShown, setFeatureVisibility, setRolledTo),
    },
    event
  );
}
