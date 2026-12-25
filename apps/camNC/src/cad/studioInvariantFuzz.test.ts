import {
  brokenParts,
  designSteps,
  evaluateCadDocument,
  parseCadDocument,
  rolledBackTo,
  type CadDocument,
  type DesignStep,
} from '@wbcnc/cad';
import { fuzzFailure, fuzzSeeds, fuzzSeedsFromEnv, seededRandom, type FuzzRandom } from '@wbcnc/cad/fuzz';
import { fuzzFixtureDocuments } from '@wbcnc/cad/fuzzFixtures';
import { expect, it } from 'vitest';
import { reorderedSteps } from './reorderSteps';
import { toggleSuppressed } from './toggleSuppressed';

/**
 * Seeded Part Studio edits on saved designs, checked against properties any parametric modeller keeps. None of them
 * needs an expected model: they find crashes, nondeterministic rebuilds and feature-list state that an edit and its
 * reverse don't restore.
 *
 * After every edit (switch a step off or on in the feature list, or drag one before another):
 * - the design rebuilds without throwing (a step that can't be built is an error on the step, not an exception);
 * - rebuilding twice gives the same parts and diagnostics;
 * - saving and loading the design rebuilds the same;
 * - switching the same step off and on again gives back the same design, parts and feature list;
 * - rolling back to the last step is the whole design, rolling back is idempotent, and every rollback rebuilds;
 * - suppressing never adds or removes rows from the feature list.
 *
 * `FUZZ_SEED=1234` replays one seed, `FUZZ_SEEDS=500` runs seeds 1..500, `FUZZ_STEPS` lengthens each run and `FUZZ_DEEP=1`
 * checks every rollback after every edit. The nightly run uses all three.
 */
const STEPS = Number(process.env.FUZZ_STEPS) || 4;
/** Rollbacks are checked on the opened and the final design, and with `FUZZ_DEEP=1` after every edit too (slower). */
const DEEP = !!process.env.FUZZ_DEEP;
const replay = 'pnpm --filter @wbcnc/camNC exec vitest run --config vitest.node.config.ts studioInvariantFuzz';
const fixtures = fuzzFixtureDocuments();

/** Steps the feature list can switch off. */
const suppressible = new Set<DesignStep['kind']>(['extrude', 'pattern', 'fillet', 'draft', 'mirror', 'split', 'copy', 'partCut']);

/**
 * Rounds numbers, and leaves out the IDs a rebuild makes up for loops whose curves were split where they cross: those
 * are new on every load of the same design (the geometry is not), so they say nothing about the result.
 */
const derivedIds = new Set(['id', 'loopId', 'entityIds']);
const rounded = (_key: string, value: unknown) => (typeof value === 'number' ? Math.round(value * 1e6) / 1e6 : value);
const derived = (key: string, value: unknown) => (derivedIds.has(key) ? undefined : value);
/** What the studio shows for a design: the built parts, the diagnostics and the feature list rows with their state. */
function rebuilt(document: CadDocument): string {
  const evaluation = evaluateCadDocument(document);
  const rows = designSteps(document).map(step => [step.id, step.kind, step.label, !!step.suppressed, step.broken ?? null]);
  return JSON.stringify(
    {
      parts: JSON.parse(JSON.stringify(evaluation.parts, derived)),
      diagnostics: evaluation.diagnostics.map(d => [d.code, d.severity, d.partId ?? null, d.message]),
      rows,
      broken: [...brokenParts(document)].sort(),
    },
    rounded
  );
}
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(value).sort()) {
        const entry = (value as Record<string, unknown>)[key];
        if (entry !== undefined) sorted[key] = canonicalize(entry);
      }
      return sorted;
    }
  }
  return value;
}

const content = (document: CadDocument) => JSON.stringify(canonicalize({ ...document, revision: 0 }));

function checkRollbacks(document: CadDocument, whole: string) {
  const steps = designSteps(document);
  if (!steps.length) return;
  expect(rebuilt(rolledBackTo(document, steps.at(-1)!.id)), 'Rolled back to the last step is the whole design').toBe(whole);
  for (const step of steps) {
    const back = rolledBackTo(document, step.id);
    const again = rolledBackTo(back, step.id);
    expect(content(again), `Rolling back to ${step.label} twice is the same as once`).toBe(content(back));
    // Rebuilds without throwing; what can't be built shows on its step.
    rebuilt(back);
    const kept = new Set(steps.slice(0, steps.indexOf(step) + 1).map(row => row.id));
    const extra = designSteps(back).filter(row => !kept.has(row.id) && row.id !== step.id);
    expect(
      extra.map(row => row.label),
      `Rolled back to ${step.label}, no later step is left`
    ).toEqual([]);
  }
}

interface Edit {
  name: string;
  document: CadDocument;
  /** The step switched off or on, for a suppress edit. */
  step?: DesignStep;
}

function suppressEdit(random: FuzzRandom, document: CadDocument): Edit | null {
  const candidates = designSteps(document).filter(step => suppressible.has(step.kind));
  if (!candidates.length) return null;
  const step = random.pick(candidates);
  return { name: `${step.suppressed ? 'unsuppress' : 'suppress'} ${step.label}`, step, document: toggleSuppressed(document, step) };
}

function reorderEdit(random: FuzzRandom, document: CadDocument): Edit | null {
  const steps = designSteps(document);
  if (steps.length < 2) return null;
  const [dragged, target] = random.sample(steps, 2) as [DesignStep, DesignStep];
  const result = reorderedSteps(document, dragged, target);
  const name = `drag ${dragged.label} before ${target.label}`;
  return 'error' in result ? { name: `${name} (refused: ${result.error})`, document } : { name, document: result.document };
}

const regressionSeeds = [28, 35, 61, 75, 132, 245];
const defaultSeeds = [...new Set([...Array.from({ length: Math.ceil(fixtures.length / 3) }, (_, i) => 3 * i + 1), ...regressionSeeds])];

// The normal suite opens every third fixture to stay quick; the nightly run opens all of them, many times.
it.each(fuzzSeeds(defaultSeeds))(
  'feature list edits rebuild deterministically and reversibly (seed %i)',
  async seed => {
    const random = seededRandom(seed);
    const fixture = fixtures[(seed - 1) % fixtures.length]!;
    const steps: string[] = [`open ${fixture.name}`];
    try {
      let document = parseCadDocument(JSON.parse(fixture.text));
      const check = (current: CadDocument, rollbacks = true) => {
        const whole = rebuilt(current);
        expect(rebuilt(current), 'Rebuilding twice gives the same result').toBe(whole);
        expect(rebuilt(parseCadDocument(JSON.parse(JSON.stringify(current)))), 'Saving and loading rebuilds the same').toBe(whole);
        if (rollbacks) checkRollbacks(current, whole);
        return whole;
      };
      check(document);
      for (let i = 0; i < STEPS; i++) {
        // Yield between deep fuzz steps so Vitest's worker IPC channel can process onTaskUpdate ACKs.
        if (DEEP) await new Promise<void>(resolve => setImmediate(resolve));
        const edit = random.chance(0.6) ? suppressEdit(random, document) : reorderEdit(random, document);
        if (!edit) continue;
        steps.push(edit.name);
        const switched = edit.step;
        if (switched) {
          const rows = designSteps(document).length;
          expect(designSteps(edit.document).length, 'Suppressing keeps every row in the feature list').toBe(rows);
          const step = designSteps(edit.document).find(row => row.id === switched.id);
          expect(step, 'The suppressed step stays in the feature list').toBeDefined();
          const back = toggleSuppressed(edit.document, step!);
          expect(content(back), 'Switching a step off and on again gives back the design').toBe(content(document));
          expect(rebuilt(back), 'Switching a step off and on again rebuilds the same').toBe(rebuilt(document));
        }
        document = edit.document;
        check(document, DEEP);
      }
      if (!DEEP) checkRollbacks(document, rebuilt(document));
    } catch (cause) {
      throw fuzzFailure({ seed, steps, cause, replay });
    }
  },
  fuzzSeedsFromEnv() ? 0 : 60_000
);

it('restores canonical document content when toggling suppressed after reordering extrude before sketch', () => {
  const fixture = fixtures.find(item => item.name === 'plate (created)') ?? fixtures[0]!;
  const initial = parseCadDocument(JSON.parse(fixture.text));
  const initialSteps = designSteps(initial);
  const sketch = initialSteps.find(step => step.kind === 'sketch')!;
  const extrude = initialSteps.find(step => step.kind === 'extrude' && step.partId === sketch.partId)!;

  const suppressed = toggleSuppressed(initial, extrude);
  const reordered = reorderedSteps(
    suppressed,
    designSteps(suppressed).find(step => step.id === extrude.id)!,
    designSteps(suppressed).find(step => step.id === sketch.id)!
  );
  if ('error' in reordered) throw new Error(reordered.error);
  const document = reordered.document;

  const editStep = designSteps(document).find(step => step.id === extrude.id)!;
  const edit = { document: toggleSuppressed(document, editStep) };
  expect(content(edit.document)).not.toBe(content(document));

  const backStep = designSteps(edit.document).find(step => step.id === extrude.id)!;
  const back = toggleSuppressed(edit.document, backStep);
  expect(content(back)).toBe(content(document));
  expect(rebuilt(back)).toBe(rebuilt(document));
});
