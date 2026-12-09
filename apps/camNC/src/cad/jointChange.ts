import { addPartJoint, updatePartCut, type CadDocument } from '@wbcnc/cad';
import type { JointChange } from './JointDialog';

/** The design with a Joint step added, or the step `id` changed. */
export function withJoint(document: CadDocument, id: string | undefined, change: JointChange): CadDocument {
  if (id) return updatePartCut(document, id, change);
  const { tools, targets, joint, clearance, clearanceExpression, cornerRelief } = change;
  return addPartJoint(document, tools, targets, joint, { value: clearance, expression: clearanceExpression }, cornerRelief).document;
}
