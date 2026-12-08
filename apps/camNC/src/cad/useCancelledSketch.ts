import { useEffect, useState } from 'react';
import type { CadDocument } from '@wbcnc/cad';
import type { CadHistoryMark } from '@wbcnc/cad-editor/session';
import type { StudioDialog } from './studioDialog';

/** A sketch cancelled in the studio: what it was, offered back for a while until anything else happens. */
export type CancelledSketch = { document: CadDocument; partId: string; before: CadHistoryMark };

/** The cancelled sketch that can still be restored: for 12 s, and only while the studio is idle with no dialog open. */
export function useCancelledSketch(busy: boolean, showWorkspace: boolean, choosingFace: boolean, dialog: StudioDialog | null) {
  const [cancelledSketch, setCancelledSketch] = useState<CancelledSketch | null>(null);
  useEffect(() => {
    if (!cancelledSketch) return;
    const timer = setTimeout(() => setCancelledSketch(null), 12_000);
    return () => clearTimeout(timer);
  }, [cancelledSketch]);
  useEffect(() => {
    // Accepting the design, or anything else that makes the editor busy, saves what's there: a restore can't race it.
    if (busy || !showWorkspace || choosingFace || dialog) setCancelledSketch(null);
  }, [busy, showWorkspace, choosingFace, dialog]);
  return [cancelledSketch, setCancelledSketch] as const;
}
