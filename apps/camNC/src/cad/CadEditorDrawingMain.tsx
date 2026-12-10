import type { ComponentProps, ReactNode } from 'react';
import { CadCanvasBar, CadPartPane, CadSketchBackdropPane, CadWorkspacePane } from './CadDrawingPanes';
import { CadOpenSketchDialog, CadSketchCanvas } from './CadEditorChrome';
import { CadSketchOverlays } from './CadSketchOverlays';
import { SketchCommandControls } from './SketchCommandControls';
import { SketchDrawing } from './SketchDrawing';
import type { StudioDialog } from './studioDialog';

type MainProps = {
  acceptanceNotice: string | null | undefined;
  dialog: StudioDialog | null;
  stepDialog: ReactNode;
  studioSession: boolean;
  showWorkspace: boolean;
  show3D: boolean;
  partHasOutline: boolean;
  studioRefusal: string | null;
  openSketchDialogProps: ComponentProps<typeof CadOpenSketchDialog> | null;
  canvasBarProps: ComponentProps<typeof CadCanvasBar>;
  workspacePaneProps: ComponentProps<typeof CadWorkspacePane>;
  partPaneProps: ComponentProps<typeof CadPartPane> | null;
  sketchBackdropProps: ComponentProps<typeof CadSketchBackdropPane> | null;
  sketchCanvasProps: Omit<ComponentProps<typeof CadSketchCanvas>, 'children'>;
  sketchDrawingProps: ComponentProps<typeof SketchDrawing>;
  commandControlsProps: ComponentProps<typeof SketchCommandControls>;
  sketchOverlaysProps: Omit<ComponentProps<typeof CadSketchOverlays>, 'commandControls'>;
};

/** The central drawing stage of CadEditor: notices, 3D workspace/part panes, backdrop, sketch SVG, and overlays. */
export function CadEditorDrawingMain({
  acceptanceNotice,
  dialog,
  stepDialog,
  studioSession,
  showWorkspace,
  show3D,
  partHasOutline,
  studioRefusal,
  openSketchDialogProps,
  canvasBarProps,
  workspacePaneProps,
  partPaneProps,
  sketchBackdropProps,
  sketchCanvasProps,
  sketchDrawingProps,
  commandControlsProps,
  sketchOverlaysProps,
}: MainProps) {
  return (
    <main className="cad-drawing">
      {acceptanceNotice && (
        <p className="cad-notice" role="alert">
          {acceptanceNotice}
        </p>
      )}
      {dialog?.kind !== 'partCut' && stepDialog}
      {studioSession && !showWorkspace && openSketchDialogProps && <CadOpenSketchDialog {...openSketchDialogProps} />}
      <CadCanvasBar {...canvasBarProps} />
      {studioSession && studioRefusal && (
        <p className="cad-notice cad-studio-refusal" role="alert">
          {studioRefusal}
        </p>
      )}
      {showWorkspace && <CadWorkspacePane {...workspacePaneProps} />}
      {!showWorkspace && show3D && partHasOutline && partPaneProps && <CadPartPane {...partPaneProps} />}
      {sketchBackdropProps && <CadSketchBackdropPane {...sketchBackdropProps} />}
      <CadSketchCanvas {...sketchCanvasProps}>
        <SketchDrawing {...sketchDrawingProps} />
      </CadSketchCanvas>
      <CadSketchOverlays commandControls={<SketchCommandControls {...commandControlsProps} />} {...sketchOverlaysProps} />
    </main>
  );
}
