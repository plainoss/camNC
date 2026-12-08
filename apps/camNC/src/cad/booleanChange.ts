import type { CadPartCut } from '@wbcnc/cad';
import type { BooleanChange } from './BooleanDialog';

/**
 * What a Boolean dialog's change sets on its step. A Union or Intersect makes no openings, so one changed from a
 * Subtract drops its clearance and bone corners.
 */
export function booleanStepChange(change: BooleanChange): Partial<Omit<CadPartCut, 'id'>> {
  return change.operation === 'subtract' ? change : { ...change, clearance: 0, clearanceExpression: undefined, cornerRelief: undefined };
}
