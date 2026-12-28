import { newCadId } from './document';
import { partCutReliefIssue } from './partCutRelief';
import { partJointIssue } from './partJoint';
import type { CadDocument, CadPartCut } from './types';

/**
 * Adds a Boolean › Subtract step that cuts the tool parts out of the target parts, with this much room around them. The
 * tools are kept unless `consumeTools` is set afterwards.
 */
export function addPartCut(
  document: CadDocument,
  tools: string[],
  targets: string[],
  clearance: { value: number; expression?: string },
  cornerRelief?: CadPartCut['cornerRelief']
): { document: CadDocument; id: string } {
  const reliefIssue = partCutReliefIssue(cornerRelief);
  if (reliefIssue) throw new Error(reliefIssue);
  if (!(clearance.value >= 0)) throw new Error('A clearance can’t be less than nothing.');
  const step: CadPartCut = {
    id: newCadId(),
    operation: 'subtract',
    tools,
    targets,
    clearance: clearance.value,
    ...(clearance.expression && { clearanceExpression: clearance.expression }),
    ...(cornerRelief !== undefined && { cornerRelief }),
  };
  const next = {
    ...document,
    revision: document.revision + 1,
    partCuts: [...(document.partCuts ?? []), step],
    ...(document.operationOrder && { operationOrder: [...document.operationOrder, step.id] }),
  };
  return { id: step.id, document: next };
}

/** Changes a step's parts or clearance. A clearance given without an expression drops the step's old one. */
export function updatePartCut(document: CadDocument, id: string, change: Partial<Omit<CadPartCut, 'id'>>): CadDocument {
  const reliefIssue = partCutReliefIssue(change.cornerRelief) ?? partJointIssue(change.joint);
  if (reliefIssue) throw new Error(reliefIssue);
  return {
    ...document,
    revision: document.revision + 1,
    partCuts: (document.partCuts ?? []).map(step => {
      if (step.id !== id) return step;
      const next = { ...step, ...change };
      if (change.clearance !== undefined && !change.clearanceExpression) delete next.clearanceExpression;
      // A Subtract that becomes a Joint has no operation any more.
      if (Object.hasOwn(change, 'operation') && change.operation === undefined) delete next.operation;
      // Kept is the default, so it's only stored when the tools are used up.
      if (Object.hasOwn(change, 'consumeTools') && !change.consumeTools) delete next.consumeTools;
      if (Object.hasOwn(change, 'cornerRelief') && change.cornerRelief === undefined) delete next.cornerRelief;
      return next;
    }),
  };
}

export function removePartCut(document: CadDocument, id: string): CadDocument {
  const next: CadDocument = {
    ...document,
    revision: document.revision + 1,
    partCuts: (document.partCuts ?? []).filter(step => step.id !== id),
    ...(document.operationOrder && { operationOrder: document.operationOrder.filter(operation => operation !== id) }),
    ...(document.legacyPartCutIds && { legacyPartCutIds: document.legacyPartCutIds.filter(operation => operation !== id) }),
  };
  if (!next.partCuts!.length) delete next.partCuts;
  return next;
}
