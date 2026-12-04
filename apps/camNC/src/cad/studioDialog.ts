import type { CadDocument, CadDrawnOn } from '@wbcnc/cad';
import type { CadHistoryMark } from '@wbcnc/cad-editor/session';
import type { PatternOpening } from './partPatternKind';
import type { StudioCommand } from './studioCommands';

/** A part's step set in its own dialog, which commits as it is edited. */
export interface StudioFeatureDialog {
  kind: 'extrude' | 'hole' | 'pattern';
  partId: string;
  /** The design and its undo history as the dialog found them, for Cancel to go back to. */
  before: CadHistoryMark;
  initialPatternKind?: PatternOpening;
}

/**
 * The one step dialog open over the Part Studio's view. Each opening is a new object: previews and split part ids
 * belong to that object, so opening the same step again starts afresh.
 */
export type StudioDialog =
  | StudioFeatureDialog
  /** A part being copied by a transform, the transformed copy being changed, or the part's own move. */
  | { kind: 'transform'; partId: string; copyId?: string; move?: boolean }
  | { kind: 'mirror'; partId: string; copyId?: string; joinId?: string }
  | { kind: 'fillet'; partId?: string; filletId?: string }
  /** A Hole being added: its sketch points picked in the view. A Hole step is changed in its feature dialog. */
  | { kind: 'newHole'; sketchId?: string }
  /** A Chamfer step being added, or the one being changed: a fillet step that cuts its edges off flat. */
  | { kind: 'chamfer'; partId?: string; filletId?: string }
  | { kind: 'plane'; id?: string; preselected?: CadDrawnOn['on'] }
  /** A Draft step being added, or the one being changed. */
  | { kind: 'draft'; partId?: string; draftId?: string }
  /** A mate connector being added, or the one being changed. */
  | { kind: 'mateConnector'; id?: string }
  /** A variable being added, or the one being changed. */
  | { kind: 'variable'; id?: string }
  /** A Boolean or Joint step being added, or the one being changed; a new Boolean can start as a Subtract. */
  | { kind: 'partCut'; id?: string; boolean?: true; joint?: true; subtract?: true }
  /** A part being split with a plane, or the Split of `partId` being changed. */
  | { kind: 'split'; partId?: string; splitId?: string };

/** The toolbar command each dialog belongs to, which shows as active while it is open. */
export const dialogCommand: Record<StudioDialog['kind'], StudioCommand> = {
  extrude: 'extrude',
  hole: 'hole',
  pattern: 'pattern',
  transform: 'transform',
  mirror: 'mirror',
  fillet: 'fillet',
  chamfer: 'chamfer',
  draft: 'draft',
  newHole: 'hole',
  plane: 'plane',
  mateConnector: 'mateConnector',
  variable: 'variable',
  partCut: 'boolean',
  split: 'split',
};

/**
 * The dialog component a dialog shows in, as its React key: a dialog with the same kind and key stays mounted when it
 * is opened again, keeping what it is waiting to have picked. A pattern dialog is mounted afresh each time (null).
 */
export function dialogKey(dialog: StudioDialog): string | null {
  switch (dialog.kind) {
    case 'extrude':
    case 'hole':
      return dialog.partId;
    case 'pattern':
      return null;
    case 'transform':
      return `${dialog.partId}:${dialog.copyId ?? 'new'}`;
    case 'mirror':
      return dialog.joinId ?? dialog.copyId ?? dialog.partId;
    case 'fillet':
    case 'chamfer':
      return dialog.filletId ?? 'new';
    case 'draft':
      return dialog.draftId ?? 'new';
    case 'newHole':
      return 'new';
    case 'plane':
    case 'mateConnector':
    case 'variable':
      return dialog.id ?? 'new';
    case 'partCut':
      return dialog.joint ? `joint:${dialog.id ?? 'new'}` : (dialog.id ?? 'new');
    case 'split':
      return dialog.partId ?? 'new';
  }
}

/** Whether opening `next` over `open` leaves the same dialog component mounted. */
export function sameDialogShown(open: StudioDialog | null, next: StudioDialog): boolean {
  const key = open && open.kind === next.kind ? dialogKey(open) : null;
  return key !== null && key === dialogKey(next);
}

export function featureDialog(dialog: StudioDialog | null): StudioFeatureDialog | null {
  return dialog && (dialog.kind === 'extrude' || dialog.kind === 'hole' || dialog.kind === 'pattern') ? dialog : null;
}

/** Whether a part clicked in the view or the Parts list goes to the dialog rather than the selection. */
export function picksParts(dialog: StudioDialog | null): boolean {
  return (
    !!dialog &&
    (dialog.kind === 'partCut' ||
      dialog.kind === 'mirror' ||
      dialog.kind === 'transform' ||
      dialog.kind === 'pattern' ||
      dialog.kind === 'split')
  );
}

/**
 * The dialog whose candidate shows in the view before it is accepted. Extrude and Hole have none: they commit each
 * edit, so the view shows the design itself.
 */
export function previewOwner(dialog: StudioDialog | null): StudioDialog | null {
  return dialog && dialog.kind !== 'extrude' && dialog.kind !== 'hole' ? dialog : null;
}

/** The design step a dialog edits, which the view rolls back to. A dialog adding a step, or setting none, has no step. */
export function editedStepId(document: CadDocument, dialog: StudioDialog | null): string | null {
  switch (dialog?.kind) {
    case 'extrude':
    case 'hole':
      return `${dialog.partId}:extrude`;
    case 'pattern':
      return document.parts.find(part => part.id === dialog.partId)?.pattern?.id ?? null;
    case 'partCut':
      return dialog.id ?? null;
    case 'transform':
      return dialog.copyId ?? (dialog.move ? `${dialog.partId}:move` : null);
    case 'mirror':
      return dialog.joinId ?? dialog.copyId ?? null;
    case 'fillet':
    case 'chamfer':
      return dialog.filletId ?? null;
    case 'split':
      return dialog.splitId ?? ((dialog.partId && document.parts.find(part => part.id === dialog.partId)?.split?.id) || null);
    default:
      return null;
  }
}
