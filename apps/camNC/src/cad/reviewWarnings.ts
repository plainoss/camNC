import type { ProposalIssue } from './assistant/proposalWarnings';

export interface WarningGroup {
  key: string;
  /** What is wrong, in a person's words, once for the whole group. */
  title: string;
  /** Why it matters or what to do, when the kind is known. */
  hint?: string;
  /** The parts it concerns, when the issues name them. */
  parts: string[];
  /** Each issue's own message, cleaned of coordinates and script syntax meant for the assistant. */
  details: string[];
}

const kKinds: Record<string, { title: string; hint?: string }> = {
  'corner-relief-skipped': {
    title: 'Some joint corners stay square',
    hint: 'A dogbone there would cut into a neighbouring edge or opening, usually because the opening is barely wider than the bit.',
  },
  'corner-unreachable': {
    title: "The bit can't reach some joint corners",
    hint: "A square-cornered part won't seat there. Add dogbones for the bit, or plan with a smaller bit.",
  },
  'relief-bit': { title: 'Dogbones are sized for a different bit than the one planned' },
  'toolpath-missing': { title: "Some cuts wouldn't be machined" },
  'toolpath-blocked': { title: 'Some parts would be blocked when machined alone' },
  'parts-collide': { title: 'Parts overlap', hint: 'Two parts need the same material. Add a joint or move one of them.' },
  'cut-outside-floor': { title: 'A cut reaches beyond the floor it sits on' },
  'pattern-copies-missing': { title: 'Some pattern copies are missing' },
  'floating-part': { title: 'A part touches nothing', hint: 'Nothing holds it in place.' },
  'may-tip': { title: 'The piece may tip over' },
  'slender-part': { title: 'A part may flex or break' },
  'fixed-thickness': { title: 'Sizes are not linked to variables', hint: "Changing the material or bit won't update them." },
  'fixed-offset': { title: 'Sizes are not linked to variables', hint: "Changing the material or bit won't update them." },
  'fixed-board-size': { title: 'Sizes are not linked to variables', hint: "Changing the material or bit won't update them." },
  'fixed-clearance': { title: 'Sizes are not linked to variables', hint: "Changing the material or bit won't update them." },
  'fixed-bit': { title: 'Sizes are not linked to variables', hint: "Changing the material or bit won't update them." },
};

/** Drops what only the assistant can use: corner coordinates and sentences of script syntax. */
export function cleanWarning(message: string): string {
  const sentences = message
    .replace(/\s*At \[[^\]]*\](?:,\s*\[[^\]]*\])*\.?/g, '')
    .split(/(?<=\.)\s+/)
    .filter(sentence => !/[{}<>]|\w\(/.test(sentence));
  return (sentences.join(' ') || message).trim();
}

const firstSentence = (message: string) =>
  cleanWarning(message)
    .split(/(?<=[.:])\s+/)[0]!
    .replace(/[.:]$/, '');

/**
 * Warnings of one kind said once: fourteen messages about the corners of six openings become two lines, each naming
 * the parts and opening to the full messages.
 */
export function groupWarnings(issues: ProposalIssue[]): WarningGroup[] {
  const groups = new Map<string, WarningGroup>();
  for (const issue of issues) {
    const kind = kKinds[issue.code];
    const key = kind ? kind.title : issue.code && issue.code !== 'undefined' ? issue.code : issue.message;
    const group = groups.get(key) ?? {
      key,
      title: kind?.title ?? firstSentence(issue.message),
      ...(kind?.hint && { hint: kind.hint }),
      parts: [],
      details: [],
    };
    groups.set(key, group);
    if (issue.part && !group.parts.includes(issue.part)) group.parts.push(issue.part);
    const detail = cleanWarning(issue.message);
    if (!group.details.includes(detail)) group.details.push(detail);
  }
  return [...groups.values()];
}
