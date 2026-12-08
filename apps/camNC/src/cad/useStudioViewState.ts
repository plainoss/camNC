import { useCallback, useEffect, useRef, useState } from 'react';
import type { CadDocument, CadDrawnOn } from '@wbcnc/cad';
import type { Tool } from './cadEditorShared';
import type { PartEdge } from './partEdges';
import { loadShownState, saveShownState } from './shownState';
import { sameDialogShown, type StudioDialog } from './studioDialog';

// CadEditor's Part Studio view state, split out of it: the open step dialog, what's picked in the studio, the part
// edges used in a sketch, and which parts and features are shown. CadEditor reads each value by its name here.

/** The studio view state CadEditor keeps for `doc`, with its shown parts and features saved under `savedDocumentId`. */
export function useStudioViewState({
  doc,
  partId,
  showWorkspace,
  tool,
  savedDocumentId,
}: {
  doc: CadDocument;
  partId: string | undefined;
  showWorkspace: boolean;
  tool: Tool;
  savedDocumentId: string;
}) {
  // The one step dialog open over the view.
  const [dialog, setDialog] = useState<StudioDialog | null>(null);
  // Picking the plane or face a new part is sketched on.
  // A new design opens with nothing picked or asked for: the first sketch starts from the toolbar, as in the reference.
  const [choosingFace, setChoosingFace] = useState(false);
  // A base plane picked in the studio, in its view or feature list, for the next sketch to be drawn on.
  // A base plane, or one of the design's planes, by its id.
  const [selectedPlane, setSelectedPlane] = useState<string | null>(null);
  // A dialog waiting for a plane or face to be picked for a direction, as the Transform dialog's Direction box.
  const [directionPicker, setDirectionPicker] = useState<((on: CadDrawnOn['on'], datum?: string, connector?: string) => void) | null>(null);
  /**
   * Opens a step's dialog in place of any other. The one it replaces is dropped, not cancelled: what an Extrude or Hole
   * dialog committed stays, as the step opened next may be made from it. The same one opened again keeps its pick.
   */
  const openDialog = (next: StudioDialog) => {
    if (!sameDialogShown(dialog, next)) setDirectionPicker(null);
    setChoosingFace(false);
    setDialog(next);
  };
  const closeDialog = () => {
    setDirectionPicker(null);
    setDialog(null);
  };
  // Where the rollback bar was moved to in the feature list: the step it sits after. Null is the end.
  const [rolledTo, setRolledTo] = useState<string | null>(null);
  // The part whose row is hovered in the feature list, highlighted in the view as the reference does.
  const [hoveredStepParts, setHoveredStepParts] = useState<string[] | null>(null);
  // The face of the part last clicked in the studio, which the next sketch is drawn on, as with a picked plane.
  const [selectedFace, setSelectedFace] = useState<Extract<CadDrawnOn['on'], { partId: string }> | null>(null);
  // A picked face goes with its part.
  useEffect(() => {
    if (selectedFace && !doc.parts.some(candidate => candidate.id === selectedFace.partId)) setSelectedFace(null);
  }, [doc.parts, selectedFace]);
  // The edges of the parts behind a studio sketch, laid on its plane, and those picked to use in it with `u`.
  const [partEdges, setPartEdges] = useState<PartEdge[]>([]);
  const [pickedEdges, setPickedEdges] = useState<string[]>([]);
  const [useNotice, setUseNotice] = useState<string | null>(null);
  // Use, started with `u` and nothing picked: each part edge clicked goes into the sketch, until Escape or another tool.
  const [usingEdges, setUsingEdges] = useState(false);
  useEffect(() => setUsingEdges(false), [partId, showWorkspace]);
  // A Use refusal belongs only to the current sketch and command.
  useEffect(() => setUseNotice(null), [partId, showWorkspace, tool, usingEdges]);
  // Picking context is local to a sketch; opening it leaves the camera where the studio was looking.
  useEffect(() => {
    setPickedEdges([]);
  }, [partId, showWorkspace]);
  const [transparentParts, setTransparentParts] = useState<ReadonlySet<string>>(() => new Set());
  // Parts hidden from the studio's view by their eye in the parts list.
  // Both are kept for the design in this browser, so a reload shows it as it was left.
  const [savedShown] = useState(() => loadShownState(savedDocumentId));
  const [hiddenParts, setHiddenParts] = useState<ReadonlySet<string>>(() => new Set(savedShown.hiddenParts));
  // Sketches, planes and the origin shown or hidden with their eyes in the feature list, where that differs from how
  // they start: a sketch shows until Extrude makes a part of it, and the rest show.
  // The sketch whose row in the feature list was clicked last, while nothing else has been picked since.
  const [sketchRowPicked, setSketchRowPicked] = useState<string | null>(null);
  const [featureVisibility, setFeatureVisibility] = useState<Readonly<Record<string, boolean>>>(savedShown.featureVisibility);
  useEffect(() => saveShownState(doc.id, { hiddenParts: [...hiddenParts], featureVisibility }), [doc.id, hiddenParts, featureVisibility]);
  const hoveredPart = useRef<string | null>(null);
  const onHoverPart = useCallback((id: string | null) => {
    hoveredPart.current = id;
  }, []);
  useEffect(() => {
    hoveredPart.current = null;
  }, [hiddenParts, showWorkspace]);
  // Why something asked for in the studio wasn't done, such as deleting a variable that's in use.
  const [studioRefusal, setStudioRefusal] = useState<string | null>(null);
  return {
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
    setPickedEdges,
    useNotice,
    setUseNotice,
    usingEdges,
    setUsingEdges,
    transparentParts,
    setTransparentParts,
    hiddenParts,
    setHiddenParts,
    sketchRowPicked,
    setSketchRowPicked,
    featureVisibility,
    setFeatureVisibility,
    hoveredPart,
    onHoverPart,
    studioRefusal,
    setStudioRefusal,
  };
}
