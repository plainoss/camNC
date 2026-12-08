import type { CadProposal } from '@wbcnc/cad-editor/proposal';

type Issue = { code?: unknown; message?: unknown; part?: unknown };

/** Report notices that say nothing about the proposal: the empty first sketch every new studio starts with. */
const kNotAboutTheProposal = new Set(['empty-sketch']);

export type ProposalIssue = { code: string; message: string; part?: string };

/** The warnings worth showing a person from a check report, once each, with their codes. */
export function checkWarningIssues(warnings: unknown): ProposalIssue[] {
  if (!Array.isArray(warnings)) return [];
  const seen = new Set<string>();
  return (warnings as Issue[])
    .filter(issue => !kNotAboutTheProposal.has(String(issue?.code)))
    .map(issue => ({
      code: String(issue?.code ?? ''),
      message: typeof issue?.message === 'string' ? issue.message : String(issue?.code ?? ''),
      ...(typeof issue?.part === 'string' && { part: issue.part }),
    }))
    .filter(issue => issue.message && !seen.has(issue.message) && seen.add(issue.message));
}

/** The messages worth showing a person from a check report's warnings, once each. */
export const checkWarningMessages = (warnings: unknown): string[] => checkWarningIssues(warnings).map(issue => issue.message);

const warnings = new WeakMap<CadProposal, ProposalIssue[]>();

/** The final check's warnings, such as a cut no tool can machine, kept with the proposal so the review shows them. */
export function bindProposalWarnings(proposal: CadProposal, report: unknown) {
  const issues = checkWarningIssues((report as { warnings?: unknown } | undefined)?.warnings);
  if (issues.length) warnings.set(proposal, issues);
}
export const proposalCheckIssues = (proposal: CadProposal) => warnings.get(proposal) ?? [];
export const proposalCheckWarnings = (proposal: CadProposal) => proposalCheckIssues(proposal).map(issue => issue.message);
