import { useRef, useState } from 'react';
import type { CadCommandCheckpoint } from '@wbcnc/cad-editor/session';
import { idleDimensionWorkflow, type DimensionWorkflow } from '@wbcnc/cad-editor/dimensionWorkflow';
import { idleDrawingGesture, type DrawingGesture } from '@wbcnc/cad-editor/drawingGesture';
import type { SketchContext, SketchContextPress } from '@wbcnc/cad-editor/sketchContext';
import type { CadSnapResult } from '@wbcnc/cad-editor/picking';
import type { CadDrawingInference } from '@wbcnc/cad-editor/drawingInference';
import type { ConstraintTool, Point, Tool, View } from './cadEditorShared';
import type { CreationValues } from './creationValues';
import type { InferredLineAxis } from './lineInference';
import type { CadSelectionBox } from './boxSelection';
import type { AnnotationGesture, BoxGesture, ChainAnchor, DragGesture, HandleDrag } from './editorGestures';
import type { SearchCommand } from './CommandSearch';
import type { CutRegion } from './cutRegions';
import type { SketchTurn } from './sketchOrbit';

// CadEditor's sketch interaction state, split out of it: the tool, selection, pending points, drawing cues, dimension
// workflow, value fields and gesture refs. CadEditor and the sketch handlers read each value by its name here.

/** The sketch editing state CadEditor keeps, starting from the saved `view` and `selectedEntityIds`. */
export function useSketchEditorState(initialView: View, initialSelected: string[]) {
  const [tool, setTool] = useState<Tool>('select');
  const polygonTool = tool === 'inscribedPolygon' || tool === 'circumscribedPolygon';
  const [construction, setConstruction] = useState(false);
  const [selected, setSelected] = useState<string[]>(initialSelected);
  const selectionHints = useRef<Record<string, Point>>({});
  const [selectedConstraints, setSelectedConstraints] = useState<string[]>([]);
  const [showConstraints, setShowConstraints] = useState(true);
  const [hoveredConstraintEntities, setHoveredConstraintEntities] = useState<string[]>([]);
  const [pending, setPending] = useState<Point[]>([]);
  // A completed line leaves a continuation anchor, not an uncommitted new segment.
  const [lineContinuation, setLineContinuation] = useState(false);
  const [chain, setChain] = useState<ChainAnchor | null>(null);
  const [contextualArc, setContextualArc] = useState(false);
  const [constraintMode, setConstraintMode] = useState<ConstraintTool | null>(null);
  /** Fix chosen with nothing selected: each click fixes or unfixes what it hits until Escape. */
  const [fixMode, setFixMode] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [hoveredPoint, setHoveredPoint] = useState<string | null>(null);
  const [snapCue, setSnapCue] = useState<{ point: Point; label: string } | null>(null);
  const lastSnap = useRef<CadSnapResult | null>(null);
  const centerArcSweep = useRef<{ last: number; sweep: number } | null>(null);
  const pendingSnaps = useRef<(CadDrawingInference | null)[]>([]);
  const lastDrawingHint = useRef<CadDrawingInference | null>(null);
  const [drawingCue, setDrawingCue] = useState<CadDrawingInference | null>(null);
  const hoveredReferences = useRef<string[]>([]);
  const inference = useRef<'horizontal' | 'vertical' | 'tangent' | null>(null);
  const tangentAxis = useRef<InferredLineAxis | null>(null);
  const [cursor, setCursor] = useState<Point>({ x: 0, y: 0 });
  const [snap, setSnap] = useState(true);
  const [view, setView] = useState(initialView);
  const [dimension, setDimension] = useState<string | null>(null);
  const [dimensionFlow, setDimensionFlow] = useState<DimensionWorkflow>(idleDimensionWorkflow);
  const drawingGesture = useRef<DrawingGesture>(idleDrawingGesture());
  const [creationValues, setCreationValues] = useState<CreationValues | null>(null);
  const dimensionMode = dimensionFlow.mode;
  const placingDimension = dimensionFlow.phase === 'placing';
  const dimensionDraft = dimensionFlow.phase === 'placing' ? dimensionFlow.preview : null;
  const dimensionSelection = dimensionFlow.phase === 'idle' ? selected : dimensionFlow.entityIds;
  const [palette, setPalette] = useState(false);
  const [searchMode, setSearchMode] = useState(true);
  const toggleCommandSearch = () => {
    setSearchMode(true);
    setPalette(value => !value);
  };
  const [searchHighlight, setSearchHighlight] = useState<SearchCommand['id'] | null>(null);
  const [message, setMessage] = useState('Choose a drawing tool or select geometry.');
  const handleDrag = useRef<HandleDrag | null>(null);
  const [selectionBox, setSelectionBox] = useState<CadSelectionBox | null>(null);
  const [regionField, setRegionField] = useState<{ entry: CutRegion; anchor: Point } | null>(null);
  const [contextMenu, setContextMenu] = useState<SketchContext | null>(null);
  const contextPress = useRef<SketchContextPress>({ phase: 'idle' });
  const creationInput = useRef<HTMLInputElement>(null);
  const newCurveCommand = useRef<{ id: string; checkpoint: CadCommandCheckpoint } | null>(null);
  const newDimensionCommand = useRef<{ id: string; checkpoint: CadCommandCheckpoint } | null>(null);
  const drag = useRef<DragGesture | null>(null);
  const annotationDrag = useRef<AnnotationGesture | null>(null);
  const boxGesture = useRef<BoxGesture | null>(null);
  // A right or middle drag: it pans, or over the parts behind a studio sketch, a right drag turns the view.
  const pan = useRef<{ x: number; y: number; view: View; turn?: SketchTurn } | null>(null);
  return {
    tool,
    setTool,
    polygonTool,
    construction,
    setConstruction,
    selected,
    setSelected,
    selectionHints,
    selectedConstraints,
    setSelectedConstraints,
    showConstraints,
    setShowConstraints,
    hoveredConstraintEntities,
    setHoveredConstraintEntities,
    pending,
    setPending,
    lineContinuation,
    setLineContinuation,
    chain,
    setChain,
    contextualArc,
    setContextualArc,
    constraintMode,
    setConstraintMode,
    fixMode,
    setFixMode,
    shortcutsOpen,
    setShortcutsOpen,
    hoveredPoint,
    setHoveredPoint,
    snapCue,
    setSnapCue,
    lastSnap,
    centerArcSweep,
    pendingSnaps,
    lastDrawingHint,
    drawingCue,
    setDrawingCue,
    hoveredReferences,
    inference,
    tangentAxis,
    cursor,
    setCursor,
    snap,
    setSnap,
    view,
    setView,
    dimension,
    setDimension,
    dimensionFlow,
    setDimensionFlow,
    drawingGesture,
    creationValues,
    setCreationValues,
    dimensionMode,
    placingDimension,
    dimensionDraft,
    dimensionSelection,
    palette,
    setPalette,
    searchMode,
    setSearchMode,
    toggleCommandSearch,
    searchHighlight,
    setSearchHighlight,
    message,
    setMessage,
    handleDrag,
    selectionBox,
    setSelectionBox,
    regionField,
    setRegionField,
    contextMenu,
    setContextMenu,
    contextPress,
    creationInput,
    newCurveCommand,
    newDimensionCommand,
    drag,
    annotationDrag,
    boxGesture,
    pan,
  };
}

export type SketchEditorState = ReturnType<typeof useSketchEditorState>;
