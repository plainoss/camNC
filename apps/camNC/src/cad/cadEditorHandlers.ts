import type { MouseEvent, PointerEvent } from 'react';
import type { CadDimension, CadDrawnOn } from '@wbcnc/cad';
import type { CadHistoryMark } from '@wbcnc/cad-editor/session';
import type { DimensionWorkflowEvent } from '@wbcnc/cad-editor/dimensionWorkflow';
import type { SketchContext, SketchContextAction, SketchContextTarget } from '@wbcnc/cad-editor/sketchContext';
import type { ConstraintTool, Point, Tool } from './cadEditorShared';
import type { SketchEditorInput } from './sketchEditorInput';
import type { DragGesture } from './editorGestures';
import type { FeatureAction, FeatureEntry } from './FeatureList';
import type { PatternOpening } from './partPatternKind';
import type { StudioCommand } from './StudioToolbar';
import { sketchPointerDown } from './sketchPointerDown';
import { sketchPointerMove, sketchPointerEnd } from './sketchPointerMove';
import { chooseSketchTool, addSketchShape } from './sketchToolActions';
import { sketchPointAt, sketchContextTarget, solveSketchDrag, startSketchAnnotationDrag } from './sketchCanvasPicking';
import {
  placeSketchDimension,
  applySketchDimensionValue,
  applySketchDimensionEvent,
  beginSketchDimension,
  editSketchDimension,
  finishSketchSpline,
  cancelSketchDimensionEdit,
  selectSketchDimension,
  applySketchCreationValue,
} from './sketchDimensionActions';
import {
  sketchTransformSelectionCenter,
  editSketchPattern,
  acceptSketchSlot,
  acceptSketchTransform,
  openSketchContext,
  keyboardSketchContext,
  toggleSketchFix,
  fixSketchGeometry,
  toggleSketchConstruction,
  sketchDoubleClick,
} from './sketchCommandActions';
import {
  acceptSketchLinearPattern,
  acceptSketchCircularPattern,
  acceptSketchFillet,
  acceptSketchChamfer,
  acceptSketchCornerPreview,
  acceptSketchOffset,
  applySketchConicRho,
  constrainSketch,
  sketchContextAction,
} from './sketchModifyActions';
import {
  closeStudioSketch,
  newStudioPartOn,
  newStudioSketchOn,
  openStudioFeature,
  openStudioSketch,
  pickStudioPlane,
  runStudioCommand,
  studioFeatureAction,
  type StudioNavigationInput,
} from './studioNavigation';

// CadEditor's handlers that pass the editor's values to the sketch and studio actions, split out of it. Each reads
// `input()` when it runs, so it gets the values of the render that made it, as it did when it was a closure there.

/** The sketch canvas's handlers, each calling its action with the editor's current `SketchEditorInput`. */
export function sketchEditorHandlers(input: () => SketchEditorInput) {
  return {
    solveDrag: (moving: DragGesture) => solveSketchDrag(input(), moving),
    cancelDimensionEdit: () => cancelSketchDimensionEdit(input()),
    selectDimension: (id: string, additive = false) => selectSketchDimension(input(), id, additive),
    editDimension: (id: string) => editSketchDimension(input(), id),
    startAnnotationDrag: (id: string, event: PointerEvent<SVGGElement>) => startSketchAnnotationDrag(input(), id, event),
    transformSelectionCenter: (ids: readonly string[]) => sketchTransformSelectionCenter(input(), ids),
    chooseTool: (next: Tool) => chooseSketchTool(input(), next),
    pointAt: (event: { clientX: number; clientY: number; shiftKey?: boolean }) => sketchPointAt(input(), event),
    addShape: (end?: Point) => addSketchShape(input(), end),
    applyDimensionValue: () => applySketchDimensionValue(input()),
    applyCreationValue: (options?: { advance?: boolean }) => applySketchCreationValue(input(), options),
    finishSpline: (keepTool = false) => finishSketchSpline(input(), keepTool),
    editPattern: (id: string) => editSketchPattern(input(), id),
    acceptSlot: () => acceptSketchSlot(input()),
    acceptCircularPattern: () => acceptSketchCircularPattern(input()),
    acceptLinearPattern: () => acceptSketchLinearPattern(input()),
    acceptTransform: () => acceptSketchTransform(input()),
    acceptChamfer: () => acceptSketchChamfer(input()),
    acceptFillet: () => acceptSketchFillet(input()),
    acceptOffset: () => acceptSketchOffset(input()),
    acceptCornerPreview: () => acceptSketchCornerPreview(input()),
    applyConicRho: () => applySketchConicRho(input()),
    openContext: (target: SketchContextTarget, position: Point) => openSketchContext(input(), target, position),
    contextTarget: (target: Element, position: Point) => sketchContextTarget(input(), target, position),
    keyboardContext: () => keyboardSketchContext(input()),
    contextAction: (action: SketchContextAction, context: SketchContext) => sketchContextAction(input(), action, context),
    placeDimension: (placed: CadDimension) => placeSketchDimension(input(), placed),
    applyDimensionEvent: (event: DimensionWorkflowEvent) => applySketchDimensionEvent(input(), event),
    beginDimension: () => beginSketchDimension(input()),
    constrain: (type: ConstraintTool) => constrainSketch(input(), type),
    toggleFix: () => toggleSketchFix(input()),
    /** Fixes the points of `targets`, or unfixes them when they are all fixed already. */
    fixGeometry: (targets: string[]) => fixSketchGeometry(input(), targets),
    toggleConstruction: () => toggleSketchConstruction(input()),
    pointerDown: (event: PointerEvent<SVGSVGElement>) => sketchPointerDown(input(), event),
    pointerMove: (event: PointerEvent<SVGSVGElement>) => sketchPointerMove(input(), event),
    pointerEnd: (cancel = false, event?: PointerEvent<SVGSVGElement>) => sketchPointerEnd(input(), cancel, event),
    doubleClick: (event: MouseEvent<SVGSVGElement>) => sketchDoubleClick(input(), event),
  };
}

/** The Part Studio's navigation handlers, each calling its action with the editor's current `StudioNavigationInput`. */
export function studioNavigationHandlers(input: () => StudioNavigationInput) {
  return {
    openFeature: (kind: 'extrude' | 'pattern' | 'hole', partId: string, before?: CadHistoryMark, initialPatternKind?: PatternOpening) =>
      openStudioFeature(input(), kind, partId, before, initialPatternKind),
    openSketch: (stepPartId: string, before?: CadHistoryMark) => openStudioSketch(input(), stepPartId, before),
    closeSketch: (keep: boolean) => closeStudioSketch(input(), keep),
    featureAction: (entry: FeatureEntry, action: FeatureAction) => studioFeatureAction(input(), entry, action),
    newPartOn: (on: CadDrawnOn['on'], datum?: string) => newStudioPartOn(input(), on, datum),
    newSketchOn: (plane: string) => newStudioSketchOn(input(), plane),
    pickPlane: (plane: string) => pickStudioPlane(input(), plane),
    studioCommand: (command: StudioCommand, initialPatternKind?: PatternOpening) => runStudioCommand(input(), command, initialPatternKind),
  };
}
