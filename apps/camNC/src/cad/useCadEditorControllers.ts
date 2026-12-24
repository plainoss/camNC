import { cadVariableProblems, dimensionValueError, drawnOnOutline, type CadDocument, type CadSketch } from '@wbcnc/cad';
import { applyPendingSketchValues, currentSketchDimension, physicalInstanceCount, sketchGridStep } from '@wbcnc/cad-editor/editorModel';
import { addDrawingRelations } from '@wbcnc/cad-editor/drawingCommit';
import type { CadDrawingInference } from '@wbcnc/cad-editor/drawingInference';
import { redoCadSession, undoCadSession, type CadHistoryMark, type CadSession } from '@wbcnc/cad-editor/session';
import {
  useEffect,
  useMemo,
  useRef,
  type Dispatch,
  type KeyboardEvent,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from 'react';
import { sketchEditorHandlers, studioNavigationHandlers } from './cadEditorHandlers';
import { dispatchCadEditorKeyDown } from './cadEditorInputs';
import { initialView, numeric, type NumericConstraint, type Point } from './cadEditorShared';
import type { CadEditorProps } from './CadEditor.types';
import { isSingleLine } from './editorHelpers';
import { faceSketchHost } from './faceSketchHost';
import { useFaceSketchCamera } from './useFaceSketchCamera';
import { fitSketchView } from './fitSketchView';
import { bindPartCorners } from './partCornerInference';
import { sketchBackdropView } from './sketchBackdropView';
import { sketchCheckDisplay } from './sketchCheckDisplay';
import { takeSketchEdges } from './sketchCommandActions';
import type { SketchEditorInput } from './sketchEditorInput';
import { removeSketchSelection } from './sketchModifyActions';
import { straightOn, type SketchTurn } from './sketchOrbit';
import { openSketchFinishReason, sketchPendingFinishReason } from './sketchPendingFinishReason';
import { projectSketchPoint } from './sketchViewport';
import type { StudioCameraRef } from './studioCamera';
import { closeStudioFeature, type StudioNavigationInput } from './studioNavigation';
import { builtStudioParts, disabledStudioCommands, listedStudioParts, studioListSource } from './studioParts';
import { cadFieldText } from './designUnits';
import { creationValueAt } from './creationValues';
import { useEditorAcceptance } from './useEditorAcceptance';
import { useFeatureShown, withMadeSketchHidden } from './useFeatureShown';
import { usePartIsolation } from './usePartIsolation';
import { useProfileSelection } from './useProfileSelection';
import { useSketchCheck } from './useSketchCheck';
import type { useSketchCommandPreviews } from './useSketchCommandPreviews';
import type { useSketchCommandState } from './useSketchCommandState';
import type { useSketchEditorState } from './useSketchEditorState';
import { useSketchValueInputFocus } from './useSketchValueInputFocus';
import type { useStudioViewState } from './useStudioViewState';
import type { usePartCutSelection } from './usePartCutSelection';
import type { useEditorVariableFields } from './useEditorVariableFields';
import type { useFeaturePreview } from './useFeaturePreview';
import type { useStudioPreview } from './useStudioPreview';
import type { ViewRequest } from '@/viewport/ModelViewport';
import type { usePatternVariableCommit } from './studioPatternVariableSource';
import type { useDesignUnits } from './designUnits';
import type { StudioFeatureDialog } from './studioDialog';

export interface CadEditorControllersArgs {
  session: CadSession;
  doc: CadDocument;
  setDocument: Dispatch<SetStateAction<CadDocument>>;
  documentRef: MutableRefObject<CadDocument>;
  part: CadDocument['parts'][number] | undefined;
  sketch: CadSketch | undefined;
  setPartId: Dispatch<SetStateAction<string>>;
  partHasOutline: boolean;
  sketchState: ReturnType<typeof useSketchEditorState>;
  commandState: ReturnType<typeof useSketchCommandState>;
  previews: ReturnType<typeof useSketchCommandPreviews>;
  studioView: ReturnType<typeof useStudioViewState>;
  feature: StudioFeatureDialog | null;
  cutSelection: ReturnType<typeof usePartCutSelection>;
  variableScope: ReturnType<typeof useEditorVariableFields>;
  normalizePatternVariableSource: ReturnType<typeof usePatternVariableCommit>['normalized'];
  featurePreview: Pick<
    ReturnType<typeof useFeaturePreview>,
    'shownDocument' | 'pastRollback' | 'solveFeedback' | 'apartIds' | 'userRollback' | 'rolledBack'
  >;
  studioPreview: ReturnType<typeof useStudioPreview>;
  sketchBefore: MutableRefObject<CadHistoryMark | null>;
  setCancelledSketch: Dispatch<SetStateAction<{ document: CadDocument; partId: string; before: CadHistoryMark } | null>>;
  publish: (next: CadDocument) => void;
  commit: (next: CadDocument) => void;
  changeSketch: (next: CadSketch) => void;
  requestSketchCheck: () => void;
  checkEpoch: number;
  busy: boolean;
  setBusy: Dispatch<SetStateAction<boolean>>;
  setFinishError: Dispatch<SetStateAction<string | null>>;
  thicknessValid: boolean;
  studioSession: boolean;
  sketchOnly: boolean;
  showWorkspace: boolean;
  setShowWorkspace: Dispatch<SetStateAction<boolean>>;
  show3D: boolean;
  setShow3D: Dispatch<SetStateAction<boolean>>;
  faceSketch: CadEditorProps['faceSketch'];
  onEditFaceSketch: CadEditorProps['onEditFaceSketch'];
  controller: CadEditorProps['controller'];
  callbacks: MutableRefObject<Pick<CadEditorProps, 'onDraftChange' | 'onFinish' | 'onCancel' | 'onFinishBlocked'>>;
  studioCamera: StudioCameraRef;
  partCameraState: StudioCameraRef;
  sketchTurn: SketchTurn;
  setSketchTurn: Dispatch<SetStateAction<SketchTurn>>;
  sketchCameraShift: [number, number];
  setSketchCameraShift: Dispatch<SetStateAction<[number, number]>>;
  setViewRequest: Dispatch<SetStateAction<ViewRequest | undefined>>;
  svg: RefObject<SVGSVGElement | null>;
  drawingGroup: RefObject<SVGGElement | null>;
  root: RefObject<HTMLDivElement | null>;
  polygonInput: RefObject<HTMLInputElement | null>;
  canvasBox: { left: number; top: number; width: number; height: number } | null;
  lastCheckedRevision: MutableRefObject<string>;
  finishing: MutableRefObject<boolean>;
  preparingDimension: MutableRefObject<boolean>;
  mounted: MutableRefObject<boolean>;
  viewWantsKeyboard: MutableRefObject<boolean>;
  restoreCanvasKeyboard: () => void;
  markerScale: number;
  lengthText: ReturnType<typeof useDesignUnits>['lengthText'];
  lengthUnit: ReturnType<typeof useDesignUnits>['lengthUnit'];
  parseCadValue: ReturnType<typeof useDesignUnits>['parseCadValue'];
}

export function useCadEditorControllers(args: CadEditorControllersArgs) {
  const {
    session,
    doc,
    setDocument,
    documentRef,
    part,
    sketch,
    setPartId,
    partHasOutline,
    sketchState,
    commandState,
    previews,
    studioView,
    feature,
    cutSelection,
    variableScope,
    normalizePatternVariableSource,
    featurePreview,
    studioPreview,
    sketchBefore,
    setCancelledSketch,
    publish,
    commit,
    changeSketch,
    requestSketchCheck,
    checkEpoch,
    busy,
    setBusy,
    setFinishError,
    thicknessValid,
    studioSession,
    sketchOnly,
    showWorkspace,
    setShowWorkspace,
    show3D,
    setShow3D,
    faceSketch,
    onEditFaceSketch,
    controller,
    callbacks,
    studioCamera,
    partCameraState,
    sketchTurn,
    setSketchTurn,
    sketchCameraShift,
    setSketchCameraShift,
    setViewRequest,
    svg,
    drawingGroup,
    root,
    polygonInput,
    canvasBox,
    lastCheckedRevision,
    finishing,
    preparingDimension,
    mounted,
    viewWantsKeyboard,
    restoreCanvasKeyboard,
    markerScale,
    lengthText,
    lengthUnit,
    parseCadValue,
  } = args;

  const {
    tool,
    selected,
    setSelected,
    selectedConstraints,
    setPending,
    pending,
    lineContinuation,
    shortcutsOpen,
    setShortcutsOpen,
    view,
    setView,
    dimension,
    dimensionDraft,
    setSearchMode,
    toggleCommandSearch,
    setMessage,
    drag,
    annotationDrag,
  } = sketchState;
  const { filletEditing, conicEditing, setRho, setConicEditing, splitFirst, modification } = commandState;
  const {
    filletSelection,
    filletPreview,
    chamferSelection,
    chamferPreview,
    cornerPreview,
    parsedCircular,
    parsedLinear,
    linearPreview,
    slotPreview,
    shownSketch,
    offsetPreview,
    transformPreview,
  } = previews;
  const {
    dialog,
    openDialog,
    closeDialog,
    choosingFace,
    setChoosingFace,
    selectedPlane,
    setSelectedPlane,
    directionPicker,
    setDirectionPicker,
    rolledTo,
    setRolledTo,
    selectedFace,
    setSelectedFace,
    partEdges,
    pickedEdges,
    setPickedEdges,
    setUseNotice,
    usingEdges,
    setUsingEdges,
    setTransparentParts,
    hiddenParts,
    setHiddenParts,
    sketchRowPicked,
    setSketchRowPicked,
    featureVisibility,
    setFeatureVisibility,
    hoveredPart,
    setStudioRefusal,
  } = studioView;
  const { shownDocument, pastRollback, solveFeedback, apartIds, userRollback, rolledBack } = featurePreview;

  const baseSketchHandlers = sketchEditorHandlers(() => sketchEditorInput());
  const collapsesLineToPoint = (
    dim: { type: string; driven?: boolean; sourceEntityId?: string; pointAId?: string; pointBId?: string },
    value: number
  ) => {
    if (value !== 0 || dim.driven || !dim.sourceEntityId || !sketch) return false;
    if (dim.type !== 'distance' && dim.type !== 'distanceX' && dim.type !== 'distanceY') return false;
    if (dimensionValueError(dim as { type: 'distance' | 'distanceX' | 'distanceY'; driven?: boolean }, 0) !== null) return false;
    if (dim.type === 'distance') return true;
    // A zero distanceX/distanceY on a diagonal line rotates it onto the axis; it only collapses a line already along that axis.
    const axisType = dim.type === 'distanceX' ? 'horizontal' : 'vertical';
    if (sketch.constraints.some(c => c.type === axisType && c.entityId === dim.sourceEntityId)) return true;
    const a = sketch.entities.find(e => e.type === 'point' && e.id === dim.pointAId);
    const b = sketch.entities.find(e => e.type === 'point' && e.id === dim.pointBId);
    if (!a || !b || a.type !== 'point' || b.type !== 'point') return false;
    return dim.type === 'distanceX' ? Math.abs(a.y - b.y) <= 1e-3 : Math.abs(a.x - b.x) <= 1e-3;
  };
  const sketchHandlers = {
    ...baseSketchHandlers,
    applyCreationValue: (options?: { advance?: boolean }) => {
      const cv = sketchState.creationValues;
      const current = cv && sketch && cv.partId === part?.id ? creationValueAt(cv, sketch) : null;
      const raw = cv?.editing
        ? cadFieldText(sketchState.creationInput.current, cv.text)
        : current
          ? lengthText(current.constraint.value)
          : '';
      const parsed = current ? parseCadValue(raw, { unit: 'mm', variables: variableScope }) : null;
      const collapsedZero = !!current && !!parsed && !('error' in parsed) && collapsesLineToPoint(current.constraint, parsed.value);
      const error = baseSketchHandlers.applyCreationValue(options);
      if (!error && collapsedZero) setMessage('Line length 0 collapses the line to a point.');
      return error;
    },
    applyDimensionValue: () => {
      const dim = currentDimension;
      const raw = inputFocus.dimensionInput.current?.value ?? '';
      const parsed =
        dim && numeric(dim) && !dim.driven && raw.trim()
          ? parseCadValue(raw, { unit: dim.type === 'angle' ? 'deg' : 'mm', variables: variableScope })
          : null;
      const collapsedZero = !!dim && numeric(dim) && !!parsed && !('error' in parsed) && collapsesLineToPoint(dim, parsed.value);
      const error = baseSketchHandlers.applyDimensionValue();
      if (!error && collapsedZero) setMessage('Line length 0 collapses the line to a point.');
      return error;
    },
  };

  const sketchCheck = useSketchCheck({
    doc,
    session,
    checkEpoch,
    sketchOnly,
    lastCheckedRevision,
    finishing,
    drag,
    annotationDrag,
    documentRef,
    setDocument,
    callbacks,
    normalizePatternVariableSource,
    solveFeedback,
  });

  const inputFocus = useSketchValueInputFocus(dimension, filletEditing, conicEditing);

  const navigateHistory = (redo = false) => {
    sketchHandlers.chooseTool('select');
    setSelected([]);
    publish(redo ? redoCadSession(session) : undoCadSession(session));
  };

  const fit = (entityIds?: readonly string[]) => {
    if (!sketch) return;
    setView(
      fitSketchView(
        sketch,
        initialView,
        entityIds,
        faceSketch?.outline,
        !faceSketch && !entityIds && part ? drawnOnOutline(documentRef.current, part) : null
      )
    );
  };

  useEffect(() => {
    if (faceSketch && !faceSketch.scene) fit();
    // Only on opening: afterwards the view is the user's.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const projectPoint = (point: Point) => projectSketchPoint(point, drawingGroup.current ?? svg.current);
  const addSnapRelations = (source: CadSketch, hints: (CadDrawingInference | null)[], curvePointIndex: number | readonly number[] = -1) =>
    sketch ? bindPartCorners(sketch, addDrawingRelations(sketch, source, hints, { tool, curvePointIndex }), hints) : source;
  const currentDimension = currentSketchDimension(sketch, dimension, dimensionDraft);
  const rejectValue = (reason: string, input?: HTMLInputElement | null) => {
    setMessage(reason);
    input?.focus();
    return reason;
  };
  const removeSelected = (entityIds: readonly string[] = selected, constraintIds: readonly string[] = selectedConstraints) =>
    removeSketchSelection(sketchEditorInput(), entityIds, constraintIds);

  // Read when a region is picked, after this render has worked out which features show.
  const shownNow = useRef<(id: string) => boolean>(() => true);
  const profiles = useProfileSelection(doc, feature, commit, setStudioRefusal, id => shownNow.current(id));
  const faceBackdrop = useFaceSketchCamera(faceSketch?.scene, view, sketchTurn, sketchCameraShift, canvasBox);
  const studioBackdrop = useMemo(() => {
    if (!studioSession || showWorkspace || show3D || !part || !canvasBox?.width || !canvasBox.height) return null;
    return sketchBackdropView(doc, part, view, sketchTurn, canvasBox, sketchCameraShift);
  }, [studioSession, showWorkspace, show3D, part, canvasBox, doc, view, sketchTurn, sketchCameraShift]);
  const sketchBackdrop = faceBackdrop ?? studioBackdrop;

  /** `u`: the picked edges become the sketch's own, fixed where they are, to draw and constrain against. */
  const takeEdges = (keys = pickedEdges) => takeSketchEdges(sketchEditorInput(), keys);

  // Built on each call, so the handlers below read this render's values, as they did when they were closures in CadEditor.
  const sketchEditorInput = (): SketchEditorInput => ({
    ...commandState,
    ...sketchState,
    acceptCircularPattern: sketchHandlers.acceptCircularPattern,
    acceptLinearPattern: sketchHandlers.acceptLinearPattern,
    acceptOffset: sketchHandlers.acceptOffset,
    acceptSlot: sketchHandlers.acceptSlot,
    acceptTransform: sketchHandlers.acceptTransform,
    addShape: sketchHandlers.addShape,
    addSnapRelations,
    applyDimensionEvent: sketchHandlers.applyDimensionEvent,
    busy,
    cancelDimensionEdit: sketchHandlers.cancelDimensionEdit,
    chamferPreview,
    chamferSelection,
    changeSketch,
    chooseTool: sketchHandlers.chooseTool,
    commit,
    contextTarget: sketchHandlers.contextTarget,
    currentDimension,
    dimensionInput: inputFocus.dimensionInput,
    doc,
    documentRef,
    drawingGroup,
    editDimension: sketchHandlers.editDimension,
    editPattern: sketchHandlers.editPattern,
    faceSketch,
    filletPreview,
    filletSelection,
    fit,
    fixGeometry: sketchHandlers.fixGeometry,
    lengthText,
    lengthUnit,
    markerScale,
    mounted,
    offsetPreview,
    openContext: sketchHandlers.openContext,
    parseCadValue,
    parsedCircular,
    parsedLinear,
    part: part!,
    partEdges,
    pickedEdges,
    placeDimension: sketchHandlers.placeDimension,
    pointAt: sketchHandlers.pointAt,
    preparingDimension,
    projectPoint,
    publish,
    rejectValue,
    removeSelected,
    requestSketchCheck,
    restoreCanvasKeyboard,
    rhoInput: inputFocus.rhoInput,
    selectDimension: sketchHandlers.selectDimension,
    session,
    setBusy,
    setDocument,
    setPickedEdges,
    setSketchTurn,
    setUseNotice,
    setUsingEdges,
    shownSketch,
    sketch: sketch!,
    sketchBackdrop,
    sketchTurn,
    slotPreview,
    solveDrag: sketchHandlers.solveDrag,
    solving: sketchCheck.solving,
    svg,
    takeEdges,
    transformPreview,
    transformSelectionCenter: sketchHandlers.transformSelectionCenter,
    usingEdges,
    variableScope,
  });

  const pendingFinishReason = sketchPendingFinishReason({
    tool,
    selected: selected.length,
    splitting: !!splitFirst,
    modification,
    drawing: !!pending.length && !lineContinuation,
    cornerReady: !!cornerPreview?.ok,
  });

  /** What's still being typed or previewed, such as a dimension or a fillet, is part of the sketch being kept. */
  const applyPendingValues = () =>
    applyPendingSketchValues({
      acceptCornerPreview: sketchHandlers.acceptCornerPreview,
      acceptOffset: sketchHandlers.acceptOffset,
      applyDimensionValue: sketchHandlers.applyDimensionValue,
      applyConicRho: sketchHandlers.applyConicRho,
      acceptLinearPattern: tool === 'linearPattern' && selected.length ? sketchHandlers.acceptLinearPattern : null,
      applyCreationValue: sketchState.creationValues?.editing ? () => sketchHandlers.applyCreationValue({ advance: false }) : null,
    });

  const acceptance = useEditorAcceptance({
    controller,
    session,
    docId: doc.id,
    documentRef,
    callbacks,
    busy,
    setBusy,
    solving: sketchCheck.solving,
    finishing,
    preparingDimension,
    thicknessValid,
    openDialog: !!dialog,
    pendingFinishReason,
    applyPendingValues,
    lineContinuation,
    setPending,
    setFinishError,
    setMessage,
    requestSketchCheck,
    restoreCanvasKeyboard,
    publish,
    commit,
    userRollback,
  });

  const faceEditor = faceSketchHost({
    part,
    copyId: cutSelection.selectedCopyId,
    prepare: acceptance.prepareDocument,
    commit,
    read: () => documentRef.current,
    onEdit: onEditFaceSketch,
    root,
    partCamera: partCameraState,
    studioCamera,
    workspace: showWorkspace,
    partView: show3D,
  });

  // Built on each call, so the navigation below reads this render's values, as it did when it was closures in CadEditor.
  const studioNavigationInput = (): StudioNavigationInput => ({
    apartIds,
    applyPendingValues,
    busy,
    canvasBox,
    chooseTool: sketchHandlers.chooseTool,
    choosingFace,
    closeDialog,
    commit,
    cutSelection,
    directionPicker,
    documentRef,
    faceEditor,
    feature,
    onEditFaceSketch,
    openDialog,
    part,
    profiles,
    publish,
    rolledTo,
    root,
    selectedFace,
    selectedPlane,
    session,
    setCancelledSketch,
    setChoosingFace,
    setDirectionPicker,
    setMessage,
    setPartId,
    setRolledTo,
    setSelected,
    setSelectedFace,
    setSelectedPlane,
    setShow3D,
    setShowWorkspace,
    setSketchCameraShift,
    setSketchRowPicked,
    setSketchTurn,
    setStudioRefusal,
    setView,
    showWorkspace,
    sketchBefore,
    sketchCameraShift,
    sketchRowPicked,
    sketchTurn,
    studioCamera,
    studioSession,
    svg,
    userRollback,
    variableScope,
    view,
    viewWantsKeyboard,
  });

  const studioNavHandlers = studioNavigationHandlers(() => studioNavigationInput());
  const closeFeature = (keep: boolean) => {
    if (keep && feature?.kind === 'extrude') setFeatureVisibility(shown => withMadeSketchHidden(shown, doc, feature.partId));
    closeStudioFeature(studioNavigationInput(), keep);
  };

  const offsetDimension = offsetPreview?.ok
    ? (offsetPreview.sketch.constraints.find(c => c.id === offsetPreview.dimensionId && numeric(c)) as NumericConstraint | undefined)
    : undefined;
  const variableProblems = cadVariableProblems(doc);
  const checkDisplay = sketchCheckDisplay({
    doc,
    partId: part?.id,
    sketch,
    sketchStatuses: sketchCheck.sketchStatuses,
    conflictedConstraints: sketchCheck.conflictedConstraints,
    variableConstraintIds: variableProblems.flatMap(problem => problem.constraintIds ?? []),
    problems: sketchCheck.problems,
    sketchProblems: sketchCheck.sketchProblems,
    status: sketchCheck.status,
    inProgress: sketchCheck.inProgress,
    solving: sketchCheck.solving,
    lastCheckedRevision: lastCheckedRevision.current,
    studioSketchOpen: studioSession && !showWorkspace,
    previewing: !!drag.current || !!cornerPreview?.ok || !!transformPreview?.ok || !!linearPreview?.ok || !!slotPreview?.ok,
  });

  const edgeOnBoard = !!(studioSession && part?.drawnOn && !part.thin && isSingleLine(part));
  const sketchFinishReason = openSketchFinishReason(sketch, checkDisplay.openSketchProblems, {
    checking: busy || sketchCheck.solving,
    pending: pendingFinishReason,
    edgeOnBoard,
    thickness: thicknessValid,
    face: !!faceSketch,
    studio: studioSession,
  });

  const listed = studioListSource(dialog?.kind, studioPreview.document, shownDocument, doc);
  const builtParts = studioSession
    ? listedStudioParts(listed, dialog, rolledBack).filter(p => !sketchCheck.unbuiltParts?.includes(p.id))
    : builtStudioParts(doc);
  const isolatePart = usePartIsolation(builtParts, cutSelection.selectedKey, hiddenParts, setHiddenParts);
  const physicalPartCount = physicalInstanceCount(builtParts);
  const turned = !!sketchBackdrop && sketchTurn !== straightOn;
  const studioDisabled = disabledStudioCommands(part, partHasOutline, builtParts.length);
  const featureShown = useFeatureShown(
    featureVisibility,
    shownDocument,
    pastRollback,
    sketchCheck.unbuiltParts,
    sketchCheck.featureProblems
  );
  shownNow.current = featureShown;

  const keyDown = (event: KeyboardEvent<HTMLDivElement>) =>
    dispatchCadEditorKeyDown(
      sketchEditorInput(),
      {
        applyCreationValue: sketchHandlers.applyCreationValue,
        beginDimension: sketchHandlers.beginDimension,
        constrain: sketchHandlers.constrain,
        featureShown,
        finishSpline: sketchHandlers.finishSpline,
        hoveredPart,
        isolatePart,
        keyboardContext: sketchHandlers.keyboardContext,
        navigateHistory,
        partHasOutline,
        pointerEnd: sketchHandlers.pointerEnd,
        polygonInput,
        selectedFace,
        selectedPlane,
        setFeatureVisibility,
        setHiddenParts,
        setRolledTo,
        setSearchMode,
        setShortcutsOpen,
        setSketchCameraShift,
        setTransparentParts,
        setViewRequest,
        shortcutsOpen,
        showWorkspace,
        studioCommand: studioNavHandlers.studioCommand,
        studioSession,
        toggleCommandSearch,
        toggleConstruction: sketchHandlers.toggleConstruction,
        toggleFix: sketchHandlers.toggleFix,
      },
      event
    );

  return {
    sketchHandlers,
    sketchCheck,
    inputFocus,
    navigateHistory,
    fit,
    currentDimension,
    keyDown,
    acceptance,
    studioNavHandlers,
    closeFeature,
    faceEditor,
    profiles,
    sketchBackdrop,
    offsetDimension,
    variableProblems,
    checkDisplay,
    grid: sketchGridStep(view.w),
    sketchFinishReason,
    sketchCanFinish: sketchFinishReason === null,
    builtParts,
    physicalPartCount,
    turned,
    studioDisabled,
    featureShown,
    setRho,
    setConicEditing,
  };
}
