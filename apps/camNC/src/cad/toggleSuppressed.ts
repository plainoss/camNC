import type { CadDocument, CadPart } from '@wbcnc/cad';
import type { DesignStep } from '@wbcnc/cad';

const flip = <T extends { suppressed?: true }>(item: T): T => {
  const next = { ...item };
  if (next.suppressed) delete next.suppressed;
  else next.suppressed = true;
  return next;
};

/** Switches a step of the design off in the feature list, or back on: an extrude, a transform, a pattern or a cut-parts step. */
export function toggleSuppressed(document: CadDocument, step: DesignStep): CadDocument {
  if (step.kind === 'partCut')
    return {
      ...document,
      revision: document.revision + 1,
      partCuts: (document.partCuts ?? []).map(cut => (cut.id === step.partCutId ? flip(cut) : cut)),
    };
  const change = (part: CadPart): CadPart => {
    if (step.kind === 'extrude') return flip(part);
    if (step.kind === 'pattern' && part.pattern) return { ...part, pattern: flip(part.pattern) };
    if (step.kind === 'fillet') return { ...part, fillets: part.fillets?.map(fillet => (fillet.id === step.id ? flip(fillet) : fillet)) };
    if (step.kind === 'draft') return { ...part, drafts: part.drafts?.map(draft => (draft.id === step.id ? flip(draft) : draft)) };
    if (step.kind === 'mirror') return { ...part, mirrorJoins: part.mirrorJoins?.map(join => (join.id === step.id ? flip(join) : join)) };
    if (step.kind === 'split' && part.split)
      return {
        ...part,
        split: part.split.id === step.id ? flip(part.split) : part.split,
        ...(part.moreSplits && { moreSplits: part.moreSplits.map(split => (split.id === step.id ? flip(split) : split)) }),
      };
    if (step.kind === 'copy') return { ...part, copies: part.copies?.map(copy => (copy.id === step.copyId ? flip(copy) : copy)) };
    return part;
  };
  return {
    ...document,
    revision: document.revision + 1,
    // A Fillet over edges of several parts is held by each of them.
    parts: document.parts.map(part =>
      part.id === step.partId || (step.kind === 'fillet' && part.fillets?.some(fillet => fillet.id === step.id)) ? change(part) : part
    ),
  };
}
