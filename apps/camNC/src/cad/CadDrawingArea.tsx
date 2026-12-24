import type { ComponentProps, ReactNode } from 'react';
import { X } from 'lucide-react';
import type { SketchEditorInput } from './sketchEditorInput';
import type { StudioNavigationInput } from './studioNavigation';
import type { sketchEditorHandlers } from './cadEditorHandlers';
import type { useSketchCommandPreviews } from './useSketchCommandPreviews';
import type { useSketchCommandState } from './useSketchCommandState';
import type { useSketchEditorState } from './useSketchEditorState';
import type { useStudioViewState } from './useStudioViewState';
import { SketchDrawing, type SketchDrawingProps } from './SketchDrawing';
import { SketchCommandControls } from './SketchCommandControls';
import { CadSketchOverlays } from './CadSketchOverlays';
import { CadCanvasBar, CadPartPane, CadSketchBackdropPane, CadWorkspacePane } from './CadDrawingPanes';
import { CadOpenSketchDialog, CadSketchCanvas } from './CadEditorChrome';

// CadEditor's drawing area, split out of it: the open sketch dialog, the canvas bar, the studio, part and sketch views,
// and the sketch canvas with its overlays. Each reads the editor's values by their names there.

type CadDrawingAreaProps = Pick<
  SketchEditorInput,
  | 'busy'
  | 'commit'
  | 'currentDimension'
  | 'dimensionInput'
  | 'doc'
  | 'documentRef'
  | 'drawingGroup'
  | 'faceSketch'
  | 'fit'
  | 'lengthText'
  | 'lengthUnit'
  | 'markerScale'
  | 'part'
  | 'rhoInput'
  | 'session'
  | 'sketch'
  | 'sketchBackdrop'
  | 'sketchTurn'
  | 'solving'
  | 'svg'
  | 'variableScope'
> &
  Pick<
    StudioNavigationInput,
    | 'canvasBox'
    | 'cutSelection'
    | 'faceEditor'
    | 'onEditFaceSketch'
    | 'profiles'
    | 'root'
    | 'setPartId'
    | 'setShow3D'
    | 'setShowWorkspace'
    | 'showWorkspace'
    | 'sketchCameraShift'
    | 'studioCamera'
    | 'studioSession'
    | 'userRollback'
  > &
  Pick<
    SketchDrawingProps,
    | 'activeSketchStatus'
    | 'entityStatus'
    | 'shownConflicts'
    | 'stroke'
    | 'grid'
    | 'lastCheckedRevision'
    | 'turned'
    | 'startHandleDrag'
    | 'offsetDimension'
  > &
  Pick<ComponentProps<typeof SketchCommandControls>, 'filletInput'> &
  Pick<ComponentProps<typeof CadSketchOverlays>, 'formatLength' | 'polygonInput' | 'studioDisabled' | 'studioCommand'> &
  Pick<
    ComponentProps<typeof CadWorkspacePane>,
    | 'extrusionDepth'
    | 'focusViewIfIdle'
    | 'featureShown'
    | 'mateConnectors'
    | 'partPicking'
    | 'pointPicker'
    | 'setViewRequest'
    | 'viewRequest'
    | 'stepDialogOpen'
    | 'shownDocument'
    | 'newPartOn'
    | 'pickPlane'
    | 'openSketch'
  > &
  Pick<ComponentProps<typeof CadPartPane>, 'partCameraState'> &
  Pick<ComponentProps<typeof CadCanvasBar>, 'partHasOutline' | 'physicalPartCount' | 'show3D'> &
  Pick<ComponentProps<typeof CadOpenSketchDialog>, 'sketchCanFinish' | 'sketchFinishReason' | 'closeSketch' | 'openFeature'> & {
    acceptanceNotice: ReactNode;
    onDismissNotice?: () => void;
    stepDialog: ReactNode;
    sketchState: ReturnType<typeof useSketchEditorState>;
    commandState: ReturnType<typeof useSketchCommandState>;
    previews: ReturnType<typeof useSketchCommandPreviews>;
    handlers: ReturnType<typeof sketchEditorHandlers>;
    studioView: ReturnType<typeof useStudioViewState>;
  };

export function CadDrawingArea({
  busy,
  canvasBox,
  commit,
  currentDimension,
  cutSelection,
  dimensionInput,
  doc,
  documentRef,
  drawingGroup,
  faceEditor,
  faceSketch,
  fit,
  lengthText,
  lengthUnit,
  markerScale,
  onEditFaceSketch,
  part,
  profiles,
  rhoInput,
  root,
  session,
  setPartId,
  setShow3D,
  setShowWorkspace,
  showWorkspace,
  sketch,
  sketchBackdrop,
  sketchCameraShift,
  sketchTurn,
  solving,
  studioCamera,
  studioSession,
  svg,
  userRollback,
  variableScope,
  activeSketchStatus,
  entityStatus,
  shownConflicts,
  stroke,
  grid,
  lastCheckedRevision,
  turned,
  startHandleDrag,
  offsetDimension,
  filletInput,
  formatLength,
  polygonInput,
  studioDisabled,
  studioCommand,
  extrusionDepth,
  focusViewIfIdle,
  featureShown,
  mateConnectors,
  partPicking,
  pointPicker,
  setViewRequest,
  viewRequest,
  stepDialogOpen,
  shownDocument,
  newPartOn,
  pickPlane,
  openSketch,
  partCameraState,
  partHasOutline,
  physicalPartCount,
  show3D,
  sketchCanFinish,
  sketchFinishReason,
  closeSketch,
  openFeature,
  acceptanceNotice,
  onDismissNotice,
  stepDialog,
  sketchState,
  commandState,
  previews,
  handlers,
  studioView,
}: CadDrawingAreaProps) {
  const {
    tool,
    drag,
    annotationDrag,
    boxGesture,
    drawingGesture,
    setHoveredPoint,
    setSnapCue,
    setDrawingCue,
    hoveredReferences,
    snap,
    setSnap,
    view,
    showConstraints,
    setShowConstraints,
    setHoveredConstraintEntities,
    selected,
    setSelected,
  } = sketchState;
  const {
    filletPreview,
    chamferSelection,
    chamferPreview,
    cornerPreview,
    parsedTransform,
    transformPreview,
    parsedCircular,
    parsedLinear,
    linearPreview,
    patternAnchor,
    slotPreview,
    slotWidthCircle,
    slotWidthCenter,
    shownSketch,
    annotationSketch,
    offsetPreview,
    extendPreview,
    mirrorPreview,
    modificationPreview,
    curvePreview,
  } = previews;
  const {
    acceptChamfer,
    acceptCircularPattern,
    acceptFillet,
    acceptLinearPattern,
    acceptOffset,
    acceptSlot,
    acceptTransform,
    addShape,
    applyConicRho,
    applyCreationValue,
    applyDimensionValue,
    beginDimension,
    cancelDimensionEdit,
    chooseTool,
    constrain,
    doubleClick,
    editDimension,
    editPattern,
    keyboardContext,
    pointerDown,
    pointerEnd,
    pointerMove,
    selectDimension,
    startAnnotationDrag,
    toggleConstruction,
    toggleFix,
  } = handlers;
  const {
    choosingFace,
    setChoosingFace,
    directionPicker,
    setDirectionPicker,
    dialog,
    hiddenParts,
    hoveredStepParts,
    onHoverPart,
    openDialog,
    selectedFace,
    setSelectedFace,
    selectedPlane,
    setSelectedPlane,
    setPartEdges,
    partEdges,
    pickedEdges,
    setSketchRowPicked,
    studioRefusal,
    setStudioRefusal,
    transparentParts,
    usingEdges,
  } = studioView;
  return (
    <main className="cad-drawing">
      {acceptanceNotice && (
        <div className="cad-notice">
          <p role="alert">{acceptanceNotice}</p>
          {onDismissNotice && (
            <button type="button" aria-label="Dismiss notice" onClick={onDismissNotice}>
              <X aria-hidden="true" />
            </button>
          )}
        </div>
      )}
      {dialog?.kind !== 'partCut' && stepDialog}
      {studioSession && !showWorkspace && part && (
        <CadOpenSketchDialog
          {...{
            part,
            doc,
            root,
            sketchCanFinish,
            busy,
            solving,
            sketchFinishReason,
            drag,
            annotationDrag,
            boxGesture,
            drawingGesture,
            closeSketch,
            session,
            setStudioRefusal,
            commit,
            openFeature,
            showConstraints,
            setShowConstraints,
            setHoveredConstraintEntities,
          }}
        />
      )}
      <CadCanvasBar
        {...{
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
          chooseTool,
          fit,
          snap,
          setSnap,
          setDrawingCue,
          setSnapCue,
          hoveredReferences,
        }}
      />
      {studioSession && studioRefusal && (
        <p className="cad-notice cad-studio-refusal" role="alert">
          {studioRefusal}
        </p>
      )}
      {showWorkspace && (
        <CadWorkspacePane
          {...{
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
            openSketch,
            setPartId,
            setShowWorkspace,
            setShow3D,
            documentRef,
            setChoosingFace,
            openDialog,
            newPartOn,
            selectedPlane,
            selectedFace,
            pickPlane,
            hoveredStepParts,
            userRollback,
            profiles,
            mateConnectors,
            setDirectionPicker,
            setSelectedFace,
            setSelectedPlane,
            stepDialog,
          }}
        />
      )}
      {!showWorkspace && show3D && partHasOutline && part && (
        <CadPartPane
          {...{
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
            newPartOn,
          }}
        />
      )}
      {sketchBackdrop && canvasBox && (
        <CadSketchBackdropPane {...{ sketchBackdrop, canvasBox, faceSketch, doc, featureShown, hiddenParts, setPartEdges }} />
      )}
      <CadSketchCanvas
        {...{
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
          pointerDown,
          pointerMove,
          pointerEnd,
          drag,
          setHoveredPoint,
          setSnapCue,
          setDrawingCue,
          keyboardContext,
        }}
        doubleClick={doubleClick}>
        <SketchDrawing
          {...commandState}
          {...sketchState}
          activeSketchStatus={activeSketchStatus}
          annotationSketch={annotationSketch}
          acceptLinearPattern={acceptLinearPattern}
          chamferPreview={chamferPreview}
          cornerPreview={cornerPreview}
          curvePreview={curvePreview}
          doc={doc}
          drawingGroup={drawingGroup}
          editDimension={editDimension}
          editPattern={editPattern}
          entityStatus={entityStatus}
          extendPreview={extendPreview}
          faceSketch={faceSketch}
          grid={grid}
          lastCheckedRevision={lastCheckedRevision}
          linearPreview={linearPreview}
          markerScale={markerScale}
          mirrorPreview={mirrorPreview}
          modificationPreview={modificationPreview}
          offsetDimension={offsetDimension}
          offsetPreview={offsetPreview}
          parsedCircular={parsedCircular}
          parsedLinear={parsedLinear}
          parsedTransform={parsedTransform}
          part={part}
          partEdges={partEdges}
          patternAnchor={patternAnchor}
          pickedEdges={pickedEdges}
          selectDimension={selectDimension}
          shownConflicts={shownConflicts}
          shownSketch={shownSketch}
          sketch={sketch}
          sketchBackdrop={sketchBackdrop}
          sketchCameraShift={sketchCameraShift}
          sketchTurn={sketchTurn}
          slotPreview={slotPreview}
          slotWidthCenter={slotWidthCenter}
          slotWidthCircle={slotWidthCircle}
          solving={solving}
          startAnnotationDrag={startAnnotationDrag}
          startHandleDrag={startHandleDrag}
          stroke={stroke}
          svg={svg}
          transformPreview={transformPreview}
          turned={turned}
        />
      </CadSketchCanvas>
      <CadSketchOverlays
        commandControls={
          <SketchCommandControls
            {...commandState}
            tool={tool}
            selected={selected}
            lengthUnit={lengthUnit}
            chooseTool={chooseTool}
            setSelected={setSelected}
            slotPreview={slotPreview}
            linearPreview={linearPreview}
            parsedCircular={parsedCircular}
            parsedLinear={parsedLinear}
            transformPreview={transformPreview}
            chamferPreview={chamferPreview}
            chamferSelection={chamferSelection}
            filletPreview={filletPreview}
            acceptSlot={acceptSlot}
            acceptCircularPattern={acceptCircularPattern}
            acceptLinearPattern={acceptLinearPattern}
            acceptTransform={acceptTransform}
            acceptChamfer={acceptChamfer}
            filletInput={filletInput}
            acceptFillet={acceptFillet}
          />
        }
        {...{
          ...commandState,
          ...sketchState,
          acceptOffset,
          addShape,
          applyConicRho,
          applyCreationValue,
          applyDimensionValue,
          beginDimension,
          cancelDimensionEdit,
          chooseTool,
          commit,
          constrain,
          currentDimension,
          dimensionInput,
          doc,
          documentRef,
          drawingGroup,
          fit,
          formatLength,
          lengthText,
          lengthUnit,
          markerScale,
          offsetDimension,
          offsetPreview,
          part,
          polygonInput,
          rhoInput,
          root,
          showWorkspace,
          sketch,
          sketchBackdrop,
          studioCommand,
          studioDisabled,
          studioSession,
          svg,
          toggleConstruction,
          toggleFix,
          variableScope,
        }}
      />
    </main>
  );
}
