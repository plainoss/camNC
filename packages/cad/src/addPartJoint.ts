import { newCadId } from './document';
import { partCutReliefIssue } from './partCutRelief';
import { partJointIssue } from './partJoint';
import type { CadDocument, CadPartCut, CadPartJoint } from './types';

/**
 * Adds a Joint step: the tenon parts get tabs or a tenon where they meet the mortise parts, which are cut to take them
 * with this much clearance on each side. Both keep being parts of their own.
 */
export function addPartJoint(
  document: CadDocument,
  tenons: string[],
  mortises: string[],
  joint: CadPartJoint,
  clearance: { value: number; expression?: string },
  cornerRelief?: CadPartCut['cornerRelief']
): { document: CadDocument; id: string } {
  const issue = partJointIssue(joint) ?? partCutReliefIssue(cornerRelief);
  if (issue) throw new Error(issue);
  if (!(clearance.value >= 0)) throw new Error('A joint’s clearance can’t be less than nothing.');
  const step: CadPartCut = {
    id: newCadId(),
    tools: tenons,
    targets: mortises,
    clearance: clearance.value,
    ...(clearance.expression && { clearanceExpression: clearance.expression }),
    ...(cornerRelief !== undefined && { cornerRelief }),
    joint,
  };
  return {
    id: step.id,
    document: {
      ...document,
      revision: document.revision + 1,
      partCuts: [...(document.partCuts ?? []), step],
      ...(document.operationOrder && { operationOrder: [...document.operationOrder, step.id] }),
    },
  };
}
