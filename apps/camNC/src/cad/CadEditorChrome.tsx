import { useEffect, useState, type Dispatch, type MouseEvent, type PointerEvent, type ReactNode, type SetStateAction } from 'react';
import { designStepLabel } from '@wbcnc/cad';
import { markCadSession, sameContent, type CadHistoryMark } from '@wbcnc/cad-editor/session';
import type { ViewRequest } from '@/cam/model/ModelViewport';
import type { ConstraintTool } from './cadEditorShared';
import type { SketchEditorInput } from './sketchEditorInput';
import type { closeStudioSketch, StudioNavigationInput } from './studioNavigation';
import { dialogCommand, type StudioDialog } from './studioDialog';
import type { SearchCommand } from './CommandSearch';
import type { AssistantProposalState } from './assistant/useAssistantProposal';
import type { useFeaturePreview } from './useFeaturePreview';
import type { useSketchCheck } from './useSketchCheck';
import type { useEditorAcceptance } from './useEditorAcceptance';
import type { disabledStudioCommands } from './studioParts';
import { StudioToolbar, type StudioCommand } from './StudioToolbar';
import { SketchToolbar } from './SketchToolbar';
import { StudioProposals } from './StudioProposals';
import { StudioSketchDialog } from './StudioSketchDialog';
import { movedSketch, setSketchPlaneCleared, setSketchPlanePick } from './sketchPlanePick';
import { sketchTools as tools } from './sketchTools';
import { sketchPlaneName } from './drawnOnName';
import { startExtrude } from './studioExtrude';
import { applyFramed } from './insertFraming';
import { straightOn } from './sketchOrbit';

// CadEditor's toolbar, open sketch dialog and sketch canvas, split out of it. Each reads the editor's values by their
// names there.

type ToolbarProps = Pick<
  StudioNavigationInput,
  | 'studioSession'
  | 'showWorkspace'
  | 'busy'
  | 'choosingFace'
  | 'session'
  | 'part'
  | 'cutSelection'
  | 'documentRef'
  | 'studioCamera'
  | 'publish'
  | 'chooseTool'
> &
  Pick<SketchEditorInput, 'doc' | 'solving' | 'tool' | 'construction' | 'fixMode' | 'constraintMode' | 'restoreCanvasKeyboard'> & {
    searchHighlight: SearchCommand['id'] | null;
    dialog: StudioDialog | null;
    studioDisabled: ReturnType<typeof disabledStudioCommands>;
    thicknessValid: boolean;
    problems: ReturnType<typeof useSketchCheck>['problems'];
    studioCommand: (command: StudioCommand) => void;
    toggleCommandSearch: () => void;
    navigateHistory: (redo?: boolean) => void;
    cancel: ReturnType<typeof useEditorAcceptance>['cancel'];
    finish: ReturnType<typeof useEditorAcceptance>['finish'];
    assistantProposalState: AssistantProposalState;
    rollbackStep: ReturnType<typeof useFeaturePreview>['rollbackStep'];
    stepDialogOpen: boolean;
    setViewRequest: Dispatch<SetStateAction<ViewRequest | undefined>>;
    sketchCanFinish: boolean;
    beginDimension: () => void;
    toggleConstruction: () => void;
    constrain: (type: ConstraintTool) => void;
    toggleFix: () => void;
    closeSketch: (keep: boolean) => ReturnType<typeof closeStudioSketch>;
  };

/** The studio's toolbar over its view, or the sketch toolbar while a sketch is open. */
export function CadEditorToolbar({
  studioSession,
  showWorkspace,
  busy,
  searchHighlight,
  choosingFace,
  dialog,
  studioDisabled,
  session,
  thicknessValid,
  solving,
  problems,
  studioCommand,
  toggleCommandSearch,
  navigateHistory,
  cancel,
  finish,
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
  beginDimension,
  chooseTool,
  toggleConstruction,
  constrain,
  toggleFix,
  closeSketch,
  restoreCanvasKeyboard,
}: ToolbarProps) {
  return studioSession && showWorkspace ? (
    <StudioToolbar
      busy={busy}
      searchHighlight={searchHighlight}
      active={choosingFace ? 'sketch' : dialog ? (dialog.kind === 'partCut' && dialog.joint ? 'joint' : dialogCommand[dialog.kind]) : null}
      disabled={studioDisabled}
      canUndo={session.past.length > 0}
      canRedo={session.future.length > 0}
      canFinish={thicknessValid && !solving && !problems.length && !dialog}
      dialogOpen={!!dialog || !!choosingFace}
      // Closing goes back to the design as it was opened, so it asks first when that loses anything.
      hasChanges={() => !sameContent(session.document, session.entry)}
      onCommand={studioCommand}
      onSearch={toggleCommandSearch}
      onUndo={() => navigateHistory()}
      onRedo={() => navigateHistory(true)}
      onCancel={() => void cancel()}
      onFinish={() => void finish()}>
      <StudioProposals
        key={doc.id}
        document={doc}
        session={session}
        checkedProposal={assistantProposalState}
        selection={part && { partId: part.id, copyId: cutSelection.selectedCopyId }}
        disabled={busy || !!rollbackStep || stepDialogOpen}
        onApply={next => applyFramed(documentRef.current, next, studioCamera.current, publish, setViewRequest)}
      />
    </StudioToolbar>
  ) : (
    <SketchToolbar
      tools={tools}
      searchHighlight={searchHighlight}
      onSearch={toggleCommandSearch}
      tool={tool}
      construction={construction}
      constraintMode={fixMode ? 'fix' : constraintMode}
      busy={busy}
      canUndo={session.past.length > 0}
      canRedo={session.future.length > 0}
      canFinish={sketchCanFinish}
      onTool={next => {
        if (next === 'dimension') beginDimension();
        else chooseTool(next);
      }}
      onConstruction={toggleConstruction}
      onConstraint={constrain}
      onFix={toggleFix}
      onUndo={() => navigateHistory()}
      onRedo={() => navigateHistory(true)}
      onCancel={() => (studioSession ? closeSketch(false) : void cancel())}
      onFinish={() => (studioSession ? closeSketch(true) : void finish())}
      onReturnToCanvas={restoreCanvasKeyboard}
      closeElsewhere={studioSession}
    />
  );
}

type OpenSketchDialogProps = Pick<StudioNavigationInput, 'part' | 'root' | 'session' | 'commit' | 'setStudioRefusal'> &
  Pick<SketchEditorInput, 'doc' | 'busy' | 'solving' | 'drag' | 'annotationDrag' | 'boxGesture' | 'drawingGesture'> & {
    sketchCanFinish: boolean;
    sketchFinishReason: string | null;
    closeSketch: (keep: boolean) => ReturnType<typeof closeStudioSketch>;
    openFeature: (kind: 'extrude', partId: string, before?: CadHistoryMark) => void;
    showConstraints: boolean;
    setShowConstraints: Dispatch<SetStateAction<boolean>>;
    setHoveredConstraintEntities: Dispatch<SetStateAction<string[]>>;
  };

/** The open studio sketch's dialog, which keeps or cancels it, or keeps it and starts an Extrude of it. */
export function CadOpenSketchDialog({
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
}: OpenSketchDialogProps & { part: NonNullable<OpenSketchDialogProps['part']> }) {
  // Its plane cleared, the sketch waits for another to be picked in the Feature list, as the reference's does. The
  // move goes in the sketch's history, so Cancel puts it back where it was.
  const [planeCleared, setPlaneCleared] = useState(false);
  useEffect(
    () => () => {
      setSketchPlanePick(null);
      setSketchPlaneCleared(null);
    },
    []
  );
  const clearPlane = () => {
    setPlaneCleared(true);
    setSketchPlaneCleared(part.id);
    setSketchPlanePick((on, datum) => {
      setPlaneCleared(false);
      setSketchPlaneCleared(null);
      commit(movedSketch(doc, part.id, on, datum));
    });
  };
  return (
    // The open sketch, closed from here as the reference's sketch dialog is: away from the studio's Done.
    <StudioSketchDialog
      key={`${doc.id}:${part.sketch.id}`}
      editor={root}
      title={designStepLabel(doc, `${part.id}:sketch`) ?? `Sketch · ${part.name}`}
      plane={sketchPlaneName(doc, part.drawnOn)}
      disabled={!sketchCanFinish || planeCleared}
      checking={busy || solving}
      reason={planeCleared ? 'Select a sketch plane' : sketchFinishReason}
      onClearPlane={planeCleared ? null : clearPlane}
      canConfirm={() => {
        // A held pointer still owns its gesture; closing here could publish its solve into the next view.
        return !drag.current && !annotationDrag.current && !boxGesture.current && drawingGesture.current.phase !== 'pressed';
      }}
      onConfirm={() => closeSketch(true)}
      // Shift+E keeps the sketch and starts an Extrude of all of it, as the reference does.
      onExtrude={() => {
        if (!closeSketch(true)) return;
        // Read after closing: a value still being typed is applied as the sketch closes.
        const before = markCadSession(session);
        const sketched = before.document.parts.find(candidate => candidate.id === part.id);
        const started = sketched && startExtrude(before.document, { part: sketched }, true, picked => picked);
        if (!started) return;
        if ('refusal' in started) return setStudioRefusal(started.refusal);
        commit(started.document);
        openFeature('extrude', started.partId, before);
      }}
      onCancel={() => closeSketch(false)}
      showConstraints={showConstraints}
      onShowConstraints={show => {
        setShowConstraints(show);
        setHoveredConstraintEntities([]);
      }}
    />
  );
}

type SketchCanvasProps = Pick<
  SketchEditorInput,
  | 'svg'
  | 'tool'
  | 'sketchBackdrop'
  | 'usingEdges'
  | 'sketchTurn'
  | 'part'
  | 'view'
  | 'drag'
  | 'setHoveredPoint'
  | 'setSnapCue'
  | 'setDrawingCue'
> & {
  showWorkspace: boolean;
  show3D: boolean;
  partHasOutline: boolean;
  pointerDown: (event: PointerEvent<SVGSVGElement>) => void;
  pointerMove: (event: PointerEvent<SVGSVGElement>) => void;
  pointerEnd: (cancel?: boolean, event?: PointerEvent<SVGSVGElement>) => void;
  doubleClick: (event: MouseEvent<SVGSVGElement>) => void;
  keyboardContext: () => void;
  children: ReactNode;
};

/** The 2D sketch canvas, which takes the drawing's pointer gestures; the drawing itself is its child. */
export function CadSketchCanvas({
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
  doubleClick,
  drag,
  setHoveredPoint,
  setSnapCue,
  setDrawingCue,
  keyboardContext,
  children,
}: SketchCanvasProps) {
  return (
    <svg
      ref={svg}
      className={`cad-canvas cad-tool-${tool}${sketchBackdrop ? ' cad-canvas-over-parts' : ''}${usingEdges ? ' cad-using-edges' : ''}`}
      style={showWorkspace || (show3D && partHasOutline) ? { display: 'none' } : undefined}
      data-sketch-turned={sketchBackdrop && sketchTurn !== straightOn ? '' : undefined}
      data-testid="cad-canvas"
      data-part-id={part?.id}
      role="img"
      aria-label="2D sketch drawing canvas"
      tabIndex={0}
      viewBox={`${view.x} ${view.y} ${view.w} ${view.h}`}
      onPointerDown={pointerDown}
      onPointerMove={pointerMove}
      onDoubleClick={doubleClick}
      onPointerLeave={() => {
        if (!drag.current) {
          setHoveredPoint(null);
          setSnapCue(null);
          setDrawingCue(null);
        }
      }}
      onPointerUp={event => pointerEnd(false, event)}
      onPointerCancel={event => pointerEnd(true, event)}
      onLostPointerCapture={event => pointerEnd(true, event)}
      onContextMenu={event => {
        event.preventDefault();
        if (event.button !== 2) keyboardContext();
      }}>
      {children}
    </svg>
  );
}
