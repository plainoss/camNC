import { standaloneSketchPoints, type CadDocument, type CadSketch, type CadSketchSolveStatus, type CadSolveResult } from '@wbcnc/cad';

export function constraintColorNotice(status?: CadSketchSolveStatus): string | undefined {
  if (status?.status !== 'solved' || status.entityAnalysis?.complete !== false) return;
  return status.entityAnalysis.limitedBy === 'engine-reset'
    ? 'Sketch solved; constraint color analysis reset'
    : 'Sketch solved; some constraint colors unavailable';
}

/**
 * What a sketch drawn as a whole part's outline gets wrong itself, found when that outline is made: these still hold
 * the sketch open. Anything else after the sketches solved belongs to a feature built from them.
 */
const PROFILE_CODES = new Set([
  'thin-profile',
  'missing-point',
  'invalid-curve',
  'invalid-curve-endpoints',
  'zero-length',
  'invalid-arc-endpoints',
  'open-profile',
  'ambiguous-profile',
  'curve-complexity',
  'intersecting-profiles',
  'empty-sketch',
  'degenerate-profile',
  'self-intersection',
  'disconnected-profile',
  'nested-island',
]);

/** Steps that fail say so on their own Feature list row, so they don't hold up finishing anything. */
const FEATURE_ROW_CODES = new Set(['revolve', 'draft', 'extrude-direction', 'invalid-thickness']);

/** An open wire is normal while sketching; conflicting constraints and bad geometry are errors. */
export function sketchFeedback(result: CadSolveResult) {
  const issues = result.diagnostics.filter(d => d.severity === 'error');
  const nativeSolved = result.sketches.length > 0 && result.sketches.every(s => s.status === 'solved');
  const inProgress = nativeSolved && issues.length > 0 && issues.every(d => d.code === 'open-profile' || d.code === 'empty-sketch');
  // Each part's profile comes first. Its face sketches are hidden here, so their freedom isn't reported as the profile's.
  const profiles = result.sketches.filter((s, i, all) => all.findIndex(other => other.partId === s.partId) === i);
  const free = profiles.reduce((sum, s) => sum + s.dof, 0);
  const empty = isEmptyDesign(result.document);
  const status = issues.some(issue => issue.code === 'solver-restarted')
    ? 'Sketch solver reset'
    : result.status === 'conflict'
      ? 'Conflicting constraints'
      : result.status === 'invalid' && !inProgress
        ? 'Sketch needs attention'
        : sketchDofStatus(free, empty);
  return {
    status,
    inProgress,
    problems: [...new Set(issues.filter(d => !FEATURE_ROW_CODES.has(d.code)).map(d => d.message))],
    /** What only the sketches got wrong: a feature built from them, broken by an edit, doesn't stop one closing. */
    sketchProblems: [...new Set(issues.filter(d => !result.featuresEvaluated || PROFILE_CODES.has(d.code)).map(d => d.message))],
    conflictedConstraintIds: [...new Set(issues.flatMap(d => d.constraintIds ?? []))],
    /** Why each part, by id, wasn't built from its solved sketch: the first error building it reported. */
    featureProblems: brokenFeatures(result, issues),
    /** The parts an error left unbuilt, as against built ones some later step of theirs failed on. */
    unbuiltParts: unbuiltParts(result, issues),
  };
}

/**
 * Why each part, by id, wasn't built from its solved sketch: the first error building it reported. A part's sketch that
 * isn't fully defined is said to be too (`<part>:sketch`), as what an edit left free is the first place to look.
 */
function brokenFeatures(result: CadSolveResult, issues: CadSolveResult['diagnostics']): Record<string, string> {
  if (!result.featuresEvaluated) return {};
  const broken: Record<string, string> = Object.fromEntries(
    issues
      .filter(d => d.partId)
      .reverse()
      .map(d => [d.partId!, d.message])
  );
  // A part's profile sketch comes first; its face sketches are its features' own.
  const profiles = result.sketches.filter((s, i, all) => all.findIndex(other => other.partId === s.partId) === i);
  const unbuilt = new Set(unbuiltParts(result, issues));
  // A part unbuilt only for want of regions to extrude, as when its sketch was emptied, isn't its sketch's fault.
  // Nor is one whose own step can't be made from it, as a Revolve across its axis.
  const unpicked = new Set(
    issues.flatMap(d =>
      d.partId && (d.code === 'region-missing' || d.code === 'region-count' || FEATURE_ROW_CODES.has(d.code)) ? [d.partId] : []
    )
  );
  for (const sketch of profiles)
    if (unbuilt.has(sketch.partId) && !unpicked.has(sketch.partId) && sketch.dof > 0)
      broken[`${sketch.partId}:sketch`] = 'is not fully defined';
  return broken;
}

function unbuiltParts(result: CadSolveResult, issues: CadSolveResult['diagnostics']): string[] {
  if (!result.featuresEvaluated) return [];
  const built = new Set(result.parts.map(part => part.partId));
  return [...new Set(issues.flatMap(d => (d.partId && !built.has(d.partId) ? [d.partId] : [])))];
}

/** What the last check of the sketches found, before there's been one or when one fails outright. */
export interface SketchProblemLists {
  problems: string[];
  sketchProblems: string[];
  featureProblems?: Readonly<Record<string, string>>;
  unbuiltParts?: readonly string[];
}

/** Whether a sketch holds nothing drawn: points on their own count, as they're what a sketch for Hole holds. */
export function isEmptySketch(sketch: CadSketch | undefined): boolean {
  return !sketch?.entities.some(e => e.type !== 'point' && !e.construction) && !(sketch && standaloneSketchPoints(sketch).length);
}

/** Whether no part of the design has anything drawn yet. */
export function isEmptyDesign(document: Pick<CadDocument, 'parts'>): boolean {
  return document.parts.every(p => isEmptySketch(p.sketch));
}

export function sketchDofStatus(dof: number, empty: boolean): string {
  return empty ? 'Empty sketch' : dof ? `${dof} ${dof === 1 ? 'degree' : 'degrees'} of freedom` : 'Fully constrained';
}
