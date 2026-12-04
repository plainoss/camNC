import { useState } from 'react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@wbcnc/ui/components/alert-dialog';
import { SketchToolGlyph, ToolHint } from './SketchToolbar';

/**
 * The studio toolbar's ✕: leaves the design as it was when it was opened. Changes made since are lost, so it asks first
 * when there are any. While a step's dialog is open it waits, as Done does: that dialog has its own ✓ and ✕.
 */
export function StudioCloseDesign({
  busy,
  dialogOpen,
  hasChanges,
  onClose,
}: {
  busy: boolean;
  /** A step's dialog is open, whose own ✕ is the one to use. */
  dialogOpen: boolean;
  /** Whether the design differs from how it was opened, read on clicking rather than on every render. */
  hasChanges: () => boolean;
  onClose: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  return (
    <>
      <ToolHint label={dialogOpen ? 'Close the open dialog first' : 'Close design, discarding changes since it was opened'}>
        <button
          type="button"
          className="cad-icon-button cad-cancel"
          aria-label="Close design"
          disabled={busy || dialogOpen}
          onClick={() => (hasChanges() ? setConfirming(true) : onClose())}>
          <SketchToolGlyph kind="cancel" />
        </button>
      </ToolHint>
      <AlertDialog open={confirming && !busy} onOpenChange={setConfirming}>
        <AlertDialogContent
          // Keys typed here are for this question, not the editor's shortcuts or its Escape.
          onKeyDown={event => event.stopPropagation()}>
          <AlertDialogHeader>
            <AlertDialogTitle>Close this design?</AlertDialogTitle>
            <AlertDialogDescription>
              The changes made since it was opened are discarded and the design goes back to how it was. Done keeps them.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep editing</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirming(false);
                onClose();
              }}>
              Discard changes
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
