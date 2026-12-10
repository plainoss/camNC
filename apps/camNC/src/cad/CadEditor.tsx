import { initialView } from './cadEditorShared';
import { DesignUnitContext, useDesignUnits } from './designUnits';
import { useSketchCommandPreviews } from './useSketchCommandPreviews';
import { type CadDocument, type CadSketch } from '@wbcnc/cad';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { cadSession, markCadSession } from '@wbcnc/cad-editor/session';
import { commitNormalizedDocument, initialStudioMode } from '@wbcnc/cad-editor/editorModel';
import { SketchContextMenu } from './SketchContextMenu';
import { cadViewState } from '@wbcnc/cad-editor/viewState';
import { type HandleDrag } from './editorGestures';
import { isEmptyDesign } from '@wbcnc/cad-editor/sketchFeedback';
import { isDemoMode } from '@/lib/demo/demo-mode';
import { useSvgPixelScale } from './sketchAppearance';
import { isBlankDesign } from './studioParts';
import { usePartCutSelection } from './usePartCutSelection';
import { usePointPicker } from './pointPicker';
import { hasOutline, replacePart } from './editorHelpers';
import { useFeaturePreview } from './useFeaturePreview';
import { SketchProblems } from './SketchProblems';
import { useAssistantProposal } from './assistant/useAssistantProposal';
import type { CadEditorProps } from './CadEditor.types';
export type { CadEditorController, CadEditorProps } from './CadEditor.types';
import type { ViewRequest } from '@/viewport/ModelViewport';
import { straightOn, type SketchTurn } from './sketchOrbit';
import { useEditorCameras } from './studioCamera';
import { initialFaceSketchView } from './faceSketchScene';
import { useExtrudeDepth } from './useExtrudeDepth';
import type { CadConnectorPick } from './PartFeatureDialogs';
import { StudioDialogHost } from './StudioDialogHost';
import { featureDialog, picksParts, previewOwner } from './studioDialog';
import { useStudioViewState } from './useStudioViewState';
import { usePatternVariableCommit } from './studioPatternVariableSource';
import { useStudioPreview } from './useStudioPreview';
import { useEditorKeyboardFocus } from './useEditorKeyboardFocus';
import { useSketchCanvasBox } from './useSketchCanvasViewport';
import { useSketchCanvasSession } from './useSketchCanvasSession';
import { useCancelledSketch } from './useCancelledSketch';
import { useSketchCommandState } from './useSketchCommandState';
import { useSketchEditorState } from './useSketchEditorState';
import { editedStep, useEditorVariableFields } from './useEditorVariableFields';
import { CadEditorDrawingMain } from './CadEditorDrawingMain';
import { CadEditorSidebar, CadPartsPanel, CadStatusFooter } from './CadEditorSidebar';
import { CadEditorToolbar } from './CadEditorChrome';
import { useCadEditorControllers } from './useCadEditorControllers';
import './cad.css';

/** Native editable source stays in one document while CAM remains a derived consumer of accepted revisions. */
export function CadEditor({
  document: initialDocument,
  editSession,
  onDraftChange,
  onFinish,
  onCancel,
  onFinishBlocked,
  saveStatus,
  notice,
  preferredPartId,
  controller,
  onEditFaceSketch,
  partCameraState: suppliedPartCamera,
  studioCameraState: suppliedStudioCamera,
  faceSketch,
  startIn3D,
  selectedStepId,
}: CadEditorProps) {
  const [session] = useState(() => editSession ?? cadSession(initialDocument));
  const [doc, setDocument] = useState(session.document);
  const assistantProposalState = useAssistantProposal(doc);
  const { parseCadValue, lengthText, formatLength, lengthUnit } = useDesignUnits(doc.lengthUnit ?? 'mm');
  const [faceOpening] = useState(() => initialFaceSketchView(faceSketch?.scene));
  const [savedView] = useState(() => cadViewState(session.document, initialView, preferredPartId));
  const [partId, setPartId] = useState(savedView.selectedPartId);
  const part = doc.parts.find(p => p.id === partId) ?? doc.parts[0];
  const sketch = part?.sketch;
  const sketchState = useSketchEditorState(faceOpening?.view ?? savedView.view, savedView.selectedEntityIds);
  const {
    tool,
    polygonTool,
    construction,
    selected,
    setSelected,
    showConstraints,
    setShowConstraints,
    setHoveredConstraintEntities,
    pending,
    constraintMode,
    fixMode,
    setHoveredPoint,
    setSnapCue,
    setDrawingCue,
    hoveredReferences,
    cursor,
    snap,
    setSnap,
    view,
    dimension,
    dimensionMode,
    drawingGesture,
    placingDimension,
    toggleCommandSearch,
    searchHighlight,
    message,
    handleDrag,
    setRegionField,
    contextMenu,
    setContextMenu,
    drag,
    annotationDrag,
    boxGesture,
  } = sketchState;
  const commandState = useSketchCommandState(lengthText, lengthUnit);
  const polygonInput = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (polygonTool && pending.length === 2) {
      polygonInput.current?.focus();
      polygonInput.current?.select();
    }
  }, [polygonTool, pending.length]);
  const [checkEpoch, setCheckEpoch] = useState(0);
  const [busy, setBusy] = useState(false);
  const [finishError, setFinishError] = useState<string | null>(null);
  const startHandleDrag = (event: { pointerId: number }, gesture: HandleDrag) => {
    handleDrag.current = gesture;
    svg.current?.setPointerCapture(event.pointerId);
  };
  const [initialMode] = useState(() =>
    initialStudioMode({
      startIn3D,
      faceSketch: !!faceSketch,
      blankDesign: isBlankDesign(doc),
      hasAnyOutline: doc.parts.some(candidate => hasOutline(doc, candidate.id)),
    })
  );
  const [show3D, setShow3D] = useState(initialMode.show3D);
  // Opening a design shows every part where it sits, once there's a part to show.
  // A new design opens there too, picking the plane its first part is sketched on, as the reference starts.
  const [showWorkspace, setShowWorkspace] = useState(initialMode.showWorkspace);
  const sketchOnly = !!faceSketch;
  // Opened as a Part Studio: the studio is home, a sketch is opened from it and closed back to it, and steps are set
  // in dialogs over the view.
  const studioSession = startIn3D !== undefined && !faceSketch;
  const [viewRequest, setViewRequest] = useState<ViewRequest>();
  const studioView = useStudioViewState({ doc, partId: part?.id, showWorkspace, tool, savedDocumentId: session.document.id });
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
    hoveredStepParts,
    setHoveredStepParts,
    selectedFace,
    setSelectedFace,
    partEdges,
    setPartEdges,
    pickedEdges,
    useNotice,
    usingEdges,
    transparentParts,
    setTransparentParts,
    hiddenParts,
    setHiddenParts,
    setSketchRowPicked,
    setFeatureVisibility,
    onHoverPart,
    studioRefusal,
    setStudioRefusal,
  } = studioView;
  // A part's step open in its dialog, with the design as it was when it opened, to go back to on cancel.
  const feature = featureDialog(dialog);
  const cutSelection = usePartCutSelection(doc, part, setPartId);
  const pointPicker = usePointPicker();
  // How far the open sketch's view is turned off straight at its plane, by right-dragging; `n` turns it back.
  const [sketchTurn, setSketchTurn] = useState<SketchTurn>(faceOpening?.turn ?? straightOn);
  const { studioCamera, partCameraState } = useEditorCameras(suppliedStudioCamera, suppliedPartCamera);
  const [sketchCameraShift, setSketchCameraShift] = useState<[number, number]>(faceOpening?.shift ?? [0, 0]);
  const stepDialogOpen = !!dialog;
  const partPicking = picksParts(dialog);
  // The design as it was when the open sketch was opened from the studio, to go back to if it's cancelled.
  // A sketch open from the start, such as a new design's first, goes back to the design as it opened.
  // A mark rather than a document: Cancel puts undo history back too, so the cancelled sketch isn't left for Undo.
  const sketchBefore = useRef(useState(() => (studioSession && !showWorkspace ? markCadSession(session) : null))[0]);
  const [cancelledSketch, setCancelledSketch] = useCancelledSketch(busy, showWorkspace, choosingFace, dialog);
  // Its region belongs to one part at one revision: applying it after either changed would write a stale cut.
  useEffect(() => setRegionField(null), [part?.id, doc.revision, setRegionField]);
  // Picking a drawing tool, by button or key, means going back to the drawing.
  useEffect(() => {
    if (tool !== 'select') {
      setShow3D(false);
      setShowWorkspace(false);
    }
  }, [tool]);
  const partHasOutline = !!part && hasOutline(doc, part.id);
  const [thicknessValid, setThicknessValid] = useState(true);
  const svg = useRef<SVGSVGElement>(null);
  // The drawing inside the canvas, which a turned sketch turns: points on screen map through it.
  const drawingGroup = useRef<SVGGElement>(null);
  const markerScale = useSvgPixelScale(svg, view);
  const root = useRef<HTMLDivElement>(null);
  // Where the drawing sits in its pane, for the parts shown behind a sketch to line up with it.
  const canvasBox = useSketchCanvasBox(svg, showWorkspace, show3D);
  const lastCheckedRevision = useRef('');
  const documentRef = useRef(doc);
  const callbacks = useRef({ onDraftChange, onFinish, onCancel, onFinishBlocked });
  callbacks.current = { onDraftChange, onFinish, onCancel, onFinishBlocked };
  const publish = (next: CadDocument) => {
    setCancelledSketch(null);
    setFinishError(null);
    documentRef.current = next;
    setDocument(next);
    callbacks.current.onDraftChange(next);
  };
  // What extrudes make of each other's sketches and parts follows each change straight away, as the solver keeps it.
  const commit = (next: CadDocument) => publish(commitNormalizedDocument(session, next));
  const changeSketch = (next: CadSketch) => part && commit(replacePart(documentRef.current, part.id, p => ({ ...p, sketch: next })));
  const { commit: variableCommit, normalized: normalizePatternVariableSource } = usePatternVariableCommit(dialog, documentRef, next =>
    commit(next)
  );
  const variableScope = useEditorVariableFields(doc, documentRef, variableCommit, editedStep(dialog, !showWorkspace && part?.id));
  const blankDesign = studioSession && isBlankDesign(doc);
  const extrusionDepth = useExtrudeDepth(doc, dialog?.kind === 'extrude' ? dialog.partId : undefined, next => commit(next));
  const studioPreview = useStudioPreview(doc, previewOwner(dialog));
  const [mateConnectors, setMateConnectors] = useState<{ from?: CadConnectorPick; to?: CadConnectorPick }>({});
  const featurePreview = useFeaturePreview({
    document:
      pointPicker.onPick && dialog?.kind === 'transform'
        ? doc
        : studioPreview.document === doc
          ? extrusionDepth.document
          : studioPreview.document,
    enabled: studioSession && showWorkspace,
    blank: blankDesign,
    rolledTo,
    dialog,
    sketching: studioSession && !showWorkspace && part ? `${part.id}:sketch` : null,
    checks: { lastCheckedRevision, setCheckEpoch },
  });
  const { rollbackStep, userRollback, shownDocument } = featurePreview;
  documentRef.current = doc;
  const finishing = useRef(false);
  const preparingDimension = useRef(false);
  const mounted = useRef(true);
  const { viewWantsKeyboard, focusViewIfIdle, dialogFocus, restoreCanvasKeyboard } = useEditorKeyboardFocus({
    root,
    svg,
    busy,
    stepDialogOpen,
    studioSession,
    showWorkspace,
    show3D,
  });
  const requestSketchCheck = () => {
    const current = documentRef.current;
    if (lastCheckedRevision.current !== `${current.id}:${current.revision}`) setCheckEpoch(epoch => epoch + 1);
  };
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const previews = useSketchCommandPreviews({
    ...commandState,
    sketch,
    tool,
    selected,
    construction,
    lengthUnit,
    variableScope,
    parseCadValue,
    markerScale,
    pending,
    cursor,
  });
  useSketchCanvasSession({ sketchState, sketch, doc, part, partId, setPartId, root, svg, drawingGroup });

  const {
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
    grid,
    sketchFinishReason,
    sketchCanFinish,
    builtParts,
    physicalPartCount,
    turned,
    studioDisabled,
    featureShown,
    setRho,
    setConicEditing,
  } = useCadEditorControllers({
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
  });

  const acceptanceNotice = notice ?? useNotice ?? finishError;
  const partsPanel = (
    <CadPartsPanel
      {...{
        doc,
        studioSession,
        physicalPartCount,
        part,
        commit,
        setPartId,
        setSelected,
        chooseTool: sketchHandlers.chooseTool,
        userRollback,
        onEditFaceSketch,
        faceEditor,
        documentRef,
        setStudioRefusal,
        faceSketch,
        builtParts,
        cutSelection,
        hiddenParts,
        setHiddenParts,
        transparentParts,
        setTransparentParts,
        variableProblems,
        sketchStatuses: sketchCheck.sketchStatuses,
        setSelectedFace,
        partPicking,
        showWorkspace,
      }}
    />
  );
  const stepDialog = showWorkspace && dialog && (
    <StudioDialogHost
      dialog={dialog}
      document={feature ? extrusionDepth.document : doc}
      variables={variableScope}
      change={change => commit(change(documentRef.current))}
      close={closeDialog}
      onOk={() => closeFeature(true)}
      onCancel={() => closeFeature(false)}
      {...{ onPreview: studioPreview.update, onConnectorsChange: setMateConnectors, partPicks: cutSelection.dialogPicks }}
      setDirectionPicker={picker => setDirectionPicker(() => picker)}
      pointPicker={pointPicker}
      depthDragging={extrusionDepth.control(shownDocument)?.dragging}
      profilePicking={profiles.enabled}
      onPickProfile={() => profiles.setEnabled(!profiles.enabled)}
      onEditSketch={studioNavHandlers.openSketch}
      cutTool={cutSelection.selectedTool}
      onCutPicked={cutSelection.showCutPicked}
    />
  );
  const content = (
    <div
      ref={root}
      className="cad-editor"
      aria-busy={busy}
      data-demo-mode={isDemoMode() || undefined}
      onKeyDown={keyDown}
      onFocus={event => {
        const target = event.target as HTMLElement;
        dialogFocus.current = target.closest('.cad-feature-dialog') ? target : null;
      }}
      onKeyUp={event => event.stopPropagation()}>
      <CadEditorToolbar
        {...{
          studioSession,
          showWorkspace,
          busy,
          searchHighlight,
          choosingFace,
          dialog,
          studioDisabled,
          session,
          thicknessValid,
          solving: sketchCheck.solving,
          problems: sketchCheck.problems,
          studioCommand: studioNavHandlers.studioCommand,
          toggleCommandSearch,
          navigateHistory,
          cancel: acceptance.cancel,
          finish: acceptance.finish,
          doc,
          assistantProposalState,
          part,
          cutSelection,
          rollbackStep,
          stepDialogOpen,
          documentRef,
          studioCamera,
          publish,
          setViewRequest,
          tool,
          construction,
          fixMode,
          constraintMode,
          sketchCanFinish,
          beginDimension: sketchHandlers.beginDimension,
          chooseTool: sketchHandlers.chooseTool,
          toggleConstruction: sketchHandlers.toggleConstruction,
          constrain: sketchHandlers.constrain,
          toggleFix: sketchHandlers.toggleFix,
          closeSketch: studioNavHandlers.closeSketch,
          restoreCanvasKeyboard,
        }}
      />
      <div className="cad-workspace" inert={busy}>
        <CadEditorSidebar
          {...{
            faceSketch,
            studioSession,
            documentRef,
            commit,
            setStudioRefusal,
            showWorkspace,
            doc,
            part,
            selectedStepId,
            profiles,
            setSketchRowPicked,
            setSelectedFace,
            dialog,
            cutSelection,
            setSelected,
            featureAction: studioNavHandlers.featureAction,
            rollbackStep,
            setRolledTo,
            setHoveredStepParts,
            selectedPlane,
            pickPlane: studioNavHandlers.pickPlane,
            newSketchOn: studioNavHandlers.newSketchOn,
            featureShown,
            featureProblems: sketchCheck.featureProblems,
            choosingFace,
            userRollback,
            studioPreview,
            setFeatureVisibility,
            partsPanel,
            variableScope,
            variableProblems,
            svg,
            setThicknessValid,
            setDirectionPicker,
            setPartId,
            chooseTool: sketchHandlers.chooseTool,
            onEditFaceSketch,
            faceEditor,
            showConstraints,
            setShowConstraints,
            setHoveredConstraintEntities,
            tool,
            placingDimension,
            dimension,
            dimensionMode,
            applyDimensionEvent: sketchHandlers.applyDimensionEvent,
            selected,
            setRho,
            setConicEditing,
          }}
        />
        <CadEditorDrawingMain
          acceptanceNotice={acceptanceNotice}
          dialog={dialog}
          stepDialog={stepDialog}
          studioSession={studioSession}
          showWorkspace={showWorkspace}
          show3D={show3D}
          partHasOutline={partHasOutline}
          studioRefusal={studioRefusal}
          openSketchDialogProps={
            part
              ? {
                  part,
                  doc,
                  root,
                  sketchCanFinish,
                  busy,
                  solving: sketchCheck.solving,
                  sketchFinishReason,
                  drag,
                  annotationDrag,
                  boxGesture,
                  drawingGesture,
                  closeSketch: studioNavHandlers.closeSketch,
                  session,
                  setStudioRefusal,
                  commit,
                  openFeature: studioNavHandlers.openFeature,
                  showConstraints,
                  setShowConstraints,
                  setHoveredConstraintEntities,
                }
              : null
          }
          canvasBarProps={{
            showWorkspace,
            physicalPartCount,
            studioSession,
            part,
            doc,
            faceSketch,
            show3D,
            svg,
            setShow3D,
            setShowWorkspace,
            partHasOutline,
            chooseTool: sketchHandlers.chooseTool,
            fit,
            snap,
            setSnap,
            setDrawingCue,
            setSnapCue,
            hoveredReferences,
          }}
          workspacePaneProps={{
            studioCamera,
            extrusionDepth,
            shownDocument,
            busy,
            stepDialogOpen,
            choosingFace,
            directionPicker,
            pointPicker,
            focusViewIfIdle,
            doc,
            viewRequest,
            setViewRequest,
            studioSession,
            transparentParts,
            cutSelection,
            part,
            setSketchRowPicked,
            partPicking,
            setSelected,
            dialog,
            hiddenParts,
            featureShown,
            onHoverPart,
            openSketch: studioNavHandlers.openSketch,
            setPartId,
            setShowWorkspace,
            setShow3D,
            documentRef,
            setChoosingFace,
            openDialog,
            newPartOn: studioNavHandlers.newPartOn,
            selectedPlane,
            selectedFace,
            pickPlane: studioNavHandlers.pickPlane,
            hoveredStepParts,
            userRollback,
            profiles,
            mateConnectors,
            setDirectionPicker,
            setSelectedFace,
            setSelectedPlane,
            stepDialog,
          }}
          partPaneProps={
            part
              ? {
                  part,
                  doc,
                  variableScope,
                  commit,
                  documentRef,
                  onEditFaceSketch,
                  faceEditor,
                  partCameraState,
                  studioSession,
                  studioCamera,
                  newPartOn: studioNavHandlers.newPartOn,
                }
              : null
          }
          sketchBackdropProps={
            sketchBackdrop && canvasBox ? { sketchBackdrop, canvasBox, faceSketch, doc, featureShown, hiddenParts, setPartEdges } : null
          }
          sketchCanvasProps={{
            svg,
            tool,
            sketchBackdrop,
            usingEdges,
            showWorkspace,
            show3D,
            partHasOutline,
            sketchTurn,
            part,
            view,
            pointerDown: sketchHandlers.pointerDown,
            pointerMove: sketchHandlers.pointerMove,
            pointerEnd: sketchHandlers.pointerEnd,
            drag,
            setHoveredPoint,
            setSnapCue,
            setDrawingCue,
            keyboardContext: sketchHandlers.keyboardContext,
            doubleClick: sketchHandlers.doubleClick,
          }}
          sketchDrawingProps={{
            ...commandState,
            ...sketchState,
            activeSketchStatus: checkDisplay.activeSketchStatus,
            annotationSketch: previews.annotationSketch,
            acceptLinearPattern: sketchHandlers.acceptLinearPattern,
            chamferPreview: previews.chamferPreview,
            cornerPreview: previews.cornerPreview,
            curvePreview: previews.curvePreview,
            doc,
            drawingGroup,
            editDimension: sketchHandlers.editDimension,
            editPattern: sketchHandlers.editPattern,
            entityStatus: checkDisplay.entityStatus,
            extendPreview: previews.extendPreview,
            faceSketch,
            grid,
            lastCheckedRevision,
            linearPreview: previews.linearPreview,
            markerScale,
            mirrorPreview: previews.mirrorPreview,
            modificationPreview: previews.modificationPreview,
            offsetDimension,
            offsetPreview: previews.offsetPreview,
            parsedCircular: previews.parsedCircular,
            parsedLinear: previews.parsedLinear,
            parsedTransform: previews.parsedTransform,
            part,
            partEdges,
            patternAnchor: previews.patternAnchor,
            pickedEdges,
            selectDimension: sketchHandlers.selectDimension,
            shownConflicts: checkDisplay.shownConflicts,
            shownSketch: previews.shownSketch,
            sketch,
            sketchBackdrop,
            sketchCameraShift,
            sketchTurn,
            slotPreview: previews.slotPreview,
            slotWidthCenter: previews.slotWidthCenter,
            slotWidthCircle: previews.slotWidthCircle,
            solving: sketchCheck.solving,
            startAnnotationDrag: sketchHandlers.startAnnotationDrag,
            startHandleDrag,
            stroke: checkDisplay.stroke,
            svg,
            transformPreview: previews.transformPreview,
            turned,
          }}
          commandControlsProps={{
            ...commandState,
            tool,
            selected,
            lengthUnit,
            chooseTool: sketchHandlers.chooseTool,
            setSelected,
            slotPreview: previews.slotPreview,
            linearPreview: previews.linearPreview,
            parsedCircular: previews.parsedCircular,
            parsedLinear: previews.parsedLinear,
            transformPreview: previews.transformPreview,
            chamferPreview: previews.chamferPreview,
            chamferSelection: previews.chamferSelection,
            filletPreview: previews.filletPreview,
            acceptSlot: sketchHandlers.acceptSlot,
            acceptCircularPattern: sketchHandlers.acceptCircularPattern,
            acceptLinearPattern: sketchHandlers.acceptLinearPattern,
            acceptTransform: sketchHandlers.acceptTransform,
            acceptChamfer: sketchHandlers.acceptChamfer,
            filletInput: inputFocus.filletInput,
            acceptFillet: sketchHandlers.acceptFillet,
          }}
          sketchOverlaysProps={{
            ...commandState,
            ...sketchState,
            acceptOffset: sketchHandlers.acceptOffset,
            addShape: sketchHandlers.addShape,
            applyConicRho: sketchHandlers.applyConicRho,
            applyCreationValue: sketchHandlers.applyCreationValue,
            applyDimensionValue: sketchHandlers.applyDimensionValue,
            beginDimension: sketchHandlers.beginDimension,
            cancelDimensionEdit: sketchHandlers.cancelDimensionEdit,
            chooseTool: sketchHandlers.chooseTool,
            commit,
            constrain: sketchHandlers.constrain,
            currentDimension,
            dimensionInput: inputFocus.dimensionInput,
            doc,
            documentRef,
            drawingGroup,
            fit,
            formatLength,
            lengthText,
            lengthUnit,
            markerScale,
            offsetDimension,
            offsetPreview: previews.offsetPreview,
            part,
            polygonInput,
            rhoInput: inputFocus.rhoInput,
            root,
            showWorkspace,
            sketch,
            sketchBackdrop,
            studioCommand: studioNavHandlers.studioCommand,
            studioDisabled,
            studioSession,
            svg,
            toggleConstruction: sketchHandlers.toggleConstruction,
            toggleFix: sketchHandlers.toggleFix,
            variableScope,
          }}
        />
      </div>
      {sketch && (
        <SketchContextMenu
          sketch={sketch}
          context={contextMenu}
          busy={busy || sketchCheck.solving}
          onClose={() => setContextMenu(null)}
          onAction={sketchHandlers.contextAction}
          onReturnToCanvas={() => svg.current?.focus()}
          {...(studioSession &&
            !showWorkspace && { confirm: { reason: sketchFinishReason, onConfirm: () => studioNavHandlers.closeSketch(true) } })}
        />
      )}
      <CadStatusFooter
        {...{
          openSketchProblems: checkDisplay.openSketchProblems,
          inProgress: sketchCheck.inProgress,
          studioSession,
          showWorkspace,
          solving: sketchCheck.solving,
          displayStatus: checkDisplay.displayStatus,
          colorNotice: checkDisplay.colorNotice,
          cancelledSketch,
          busy,
          commit,
          openSketch: studioNavHandlers.openSketch,
          acceptanceNotice,
          message,
          saveStatus,
        }}
      />
      {!acceptanceNotice && (
        <SketchProblems problems={checkDisplay.openSketchProblems} inProgress={sketchCheck.inProgress} nothingDrawn={isEmptyDesign(doc)} />
      )}
    </div>
  );
  return <DesignUnitContext value={lengthUnit}>{content}</DesignUnitContext>;
}
