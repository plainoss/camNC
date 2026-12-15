import { useEffect, type RefObject } from 'react';
import { visibleSketchPointIds, type CadDocument, type CadPart, type CadSketch } from '@wbcnc/cad';
import { acquireCadKeyboard } from '@wbcnc/cad-editor/keyboardOwnership';
import { transitionDimensionWorkflow } from '@wbcnc/cad-editor/dimensionWorkflow';
import { idleDrawingGesture } from '@wbcnc/cad-editor/drawingGesture';
import { saveCadViewState } from '@wbcnc/cad-editor/viewState';
import { associatedEntityIds } from '@wbcnc/cad-editor/inlineConstraintLayout';
import { focusSketchCanvas } from './sketchViewport';
import { useEditorDocumentKeys } from './useEditorDocumentKeys';
import { useSketchTouchGestures, useSketchWheelZoom } from './useSketchCanvasViewport';
import type { SketchEditorState } from './useSketchEditorState';

type SketchCanvasSessionInput = {
  sketchState: SketchEditorState;
  sketch: CadSketch | undefined;
  doc: CadDocument;
  part: CadPart | undefined;
  partId: string;
  setPartId: (partId: string) => void;
  root: RefObject<HTMLDivElement | null>;
  svg: RefObject<SVGSVGElement | null>;
  drawingGroup: RefObject<SVGGElement | null>;
};

/**
 * The sketch canvas's lifetime in the editor: it takes the keyboard while mounted, zooms on the wheel, drops selected
 * entities and constraints the sketch no longer shows, saves the view and selection, and keeps a placing dimension in
 * step with the sketch.
 */
export function useSketchCanvasSession({
  sketchState,
  sketch,
  doc,
  part,
  partId,
  setPartId,
  root,
  svg,
  drawingGroup,
}: SketchCanvasSessionInput) {
  const {
    drag,
    annotationDrag,
    boxGesture,
    drawingGesture,
    contextPress,
    setView,
    selected,
    setSelected,
    selectedConstraints,
    setSelectedConstraints,
    dimensionDraft,
    view,
    setDimensionFlow,
  } = sketchState;
  useEffect(() => {
    focusSketchCanvas(svg.current);
    const release = acquireCadKeyboard();
    return () => {
      drag.current = null;
      annotationDrag.current = null;
      boxGesture.current = null;
      drawingGesture.current = idleDrawingGesture();
      contextPress.current = { phase: 'idle' };
      release();
    };
    // The refs are the editor's, the same on every render, so this still runs only on mount and unmount.
  }, [svg, drag, annotationDrag, boxGesture, drawingGesture, contextPress]);
  useEditorDocumentKeys(root);
  useSketchWheelZoom(svg, drawingGroup, setView);
  useSketchTouchGestures(svg, setView, drawingGroup);
  useEffect(() => {
    const visible = sketch && visibleSketchPointIds(sketch, selected);
    const validSelected = selected.filter(id =>
      sketch?.entities.some(entity => entity.id === id && (entity.type !== 'point' || visible?.has(id)))
    );
    if (validSelected.length !== selected.length) setSelected(validSelected);
    const validConstraints = selectedConstraints.filter(
      id => id === dimensionDraft?.id || (!!sketch && associatedEntityIds(sketch, id).length > 0)
    );
    if (validConstraints.length !== selectedConstraints.length) setSelectedConstraints(validConstraints);
    if (partId !== (part?.id ?? '')) setPartId(part?.id ?? '');
    saveCadViewState(doc.id, { selectedPartId: part?.id ?? '', view, selectedEntityIds: validSelected });
  }, [doc.id, part, partId, selected, selectedConstraints, dimensionDraft, sketch, view, setSelected, setSelectedConstraints, setPartId]);
  useEffect(() => {
    if (!sketch) return;
    setDimensionFlow(previous =>
      previous.phase === 'idle' ? previous : transitionDimensionWorkflow(sketch, previous, { type: 'refresh' }).state
    );
  }, [sketch, setDimensionFlow]);
}
