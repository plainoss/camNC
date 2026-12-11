import { createPlateDocument } from '@wbcnc/cad';
import { cadProposal } from '@wbcnc/cad-editor/proposal';
import { expect, it } from 'vitest';
import { bindProposalRequirements, confirmRequirements, readRequirements, requirementProposalRefusal } from './requirementStore';

it('invalidates an already reviewed proposal when confirmed requirements change', () => {
  const base = createPlateDocument();
  const confirmed = confirmRequirements(base.id, { width: 280 });
  const proposal = cadProposal(base, base);
  bindProposalRequirements(proposal, confirmed.revision);
  expect(requirementProposalRefusal(proposal)).toBeUndefined();
  confirmRequirements(base.id, { width: 280 });
  expect(readRequirements(base.id).revision).toBe(confirmed.revision);
  confirmRequirements(base.id, { width: 300 });
  expect(requirementProposalRefusal(proposal)).toMatch(/requirements changed/);
  expect(requirementProposalRefusal(cadProposal(base, base))).toBeUndefined();
});

it('canonicalizes cleared optional fields without retaining an active empty contract', () => {
  const base = createPlateDocument();
  confirmRequirements(base.id, { width: 280 });
  const cleared = confirmRequirements(base.id, { width: undefined, preserveExistingIds: undefined });
  expect(cleared.requirements).toEqual({});
  expect(confirmRequirements(base.id, {}).revision).toBe(cleared.revision);
});
