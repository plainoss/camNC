import type { CadPoint, EvaluatedCadPart } from '@wbcnc/cad';
import {
  DEFAULT_SETTINGS,
  DEFAULT_TABS,
  DEFAULT_TOOL,
  planBoard,
  type BoardRequest,
  type PlanResult,
  type profileFeatures,
} from '@wbcnc/cam';
import { cutPartsCornerReach } from './cornerReach';
import type { CadToolpathSummary } from './inspectTypes';

/** Room around the part on its board, mm: enough for the bit and the tabs. */
const BOARD_MARGIN = 20;
const kCachedPartName = '__cad_toolpath_part__';
const round = (value: number) => Math.round(value * 1000) / 1000;

/**
 * Planned summaries by normalized evaluated geometry and CAM settings, so unchanged, translated, renamed, and
 * symmetric parts reuse one plan across inspections and refinements. Planning one part takes up to a second.
 */
const plannedSummaries = new Map<string, CadToolpathSummary>();
const kPlannedSummaries = 512;

/** Translate a polygon loop to the part's local origin, orient it CCW, and start at its lexicographically smallest vertex. */
function canonicalRing(ring: readonly CadPoint[], ox: number, oy: number): CadPoint[] {
  if (!ring.length) return [];
  const pts = ring.map(p => ({ x: p.x - ox, y: p.y - oy }));
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % pts.length]!;
    area += a.x * b.y - b.x * a.y;
  }
  const ccw = area < 0 ? pts.reverse() : pts;
  let best = 0;
  for (let i = 1; i < ccw.length; i++) {
    const a = ccw[i]!;
    const b = ccw[best]!;
    if (a.x < b.x || (a.x === b.x && a.y < b.y)) best = i;
  }
  return best === 0 ? ccw : [...ccw.slice(best), ...ccw.slice(0, best)];
}

/**
 * Normalize part geometry relative to its profile origin and canonicalize cut IDs (preserving `cut-parts:` sibling
 * piece grouping) so identical/symmetric parts share one cache entry without leaking part names or cut handles.
 */
function normalizeForToolpathCache(
  source: EvaluatedCadPart,
  ox: number,
  oy: number
): { normalized: EvaluatedCadPart; realCutIds: string[]; canonicalIdToIndex: Map<string, number> } {
  const groupIds = new Map<string, number>();
  const realCutIds: string[] = [];
  const canonicalIdToIndex = new Map<string, number>();
  const shiftBox = (box: { x0: number; y0: number; x1: number; y1: number }) => ({
    x0: box.x0 - ox,
    y0: box.y0 - oy,
    x1: box.x1 - ox,
    y1: box.y1 - oy,
  });
  const cuts = (source.cuts ?? []).map((cut, index) => {
    realCutIds.push(cut.id);
    let canonicalId: string;
    if (cut.id.startsWith('cut-parts:')) {
      const piece = cut.id.replace(/#\d+$/, '');
      let group = groupIds.get(piece);
      if (group === undefined) {
        group = groupIds.size;
        groupIds.set(piece, group);
      }
      canonicalId = `cut-parts:${group}#${index}`;
    } else {
      canonicalId = `cut:${index}`;
    }
    canonicalIdToIndex.set(canonicalId, index);
    return {
      ...cut,
      id: canonicalId,
      outline: canonicalRing(cut.outline, ox, oy),
      islands: cut.islands.map(island => canonicalRing(island, ox, oy)),
      ...(cut.opening && { opening: shiftBox(cut.opening) }),
      ...(cut.tool && { tool: shiftBox(cut.tool) }),
    };
  });
  return {
    normalized: {
      ...source,
      partId: 'part',
      name: kCachedPartName,
      outline: canonicalRing(source.outline, ox, oy),
      holes: source.holes.map(hole => canonicalRing(hole, ox, oy)),
      cuts,
    },
    realCutIds,
    canonicalIdToIndex,
  };
}

export function toolpathSummary(
  source: EvaluatedCadPart,
  profile: ReturnType<typeof profileFeatures>,
  options: { cornerRelief?: number; bit?: number; cutName: (id: string) => string }
): { summary: CadToolpathSummary; cacheHit: boolean } {
  const { cornerRelief, bit } = options;
  const { ox, oy } = { ox: profile.offset.x, oy: profile.offset.y };
  const { normalized, realCutIds, canonicalIdToIndex } = normalizeForToolpathCache(source, ox, oy);
  const canCache = !source.name.includes(kCachedPartName);
  const key = canCache
    ? JSON.stringify({
        thickness: normalized.thickness,
        outline: normalized.outline,
        holes: normalized.holes,
        cuts: (normalized.cuts ?? []).map(cut => ({
          id: cut.id,
          side: cut.side,
          from: cut.from,
          to: cut.to,
          through: cut.through,
          outline: cut.outline,
          islands: cut.islands,
          tool: cut.tool,
          relief: cut.relief,
          tipAngle: cut.tipAngle,
        })),
        cornerRelief,
        bit,
      })
    : '';
  let cached = canCache ? plannedSummaries.get(key) : undefined;
  const cacheHit = cached !== undefined;
  if (cached) {
    plannedSummaries.delete(key);
    plannedSummaries.set(key, cached);
  } else {
    cached = planToolpathSummary(normalized, profile, cornerRelief, bit);
    if (canCache) {
      if (plannedSummaries.size >= kPlannedSummaries) plannedSummaries.delete(plannedSummaries.keys().next().value!);
      plannedSummaries.set(key, cached);
    }
  }
  // Each report gets its own copy, so a caller changing one can't change what a later inspection returns.
  const copy = structuredClone(cached);
  if (source.name !== kCachedPartName) {
    const extraPrefix = source.name.includes(' · ') ? `${source.name.slice(source.name.indexOf(' · ') + 3)} · ` : '';
    if (extraPrefix) {
      copy.operations = copy.operations.map(op => ({
        ...op,
        label: op.label.startsWith('Side B: ') ? `Side B: ${extraPrefix}${op.label.slice(8)}` : `${extraPrefix}${op.label}`,
      }));
    }
    copy.warnings = copy.warnings.map(warning => warning.replaceAll(kCachedPartName, source.name));
    copy.blocked = copy.blocked.map(item => item.replaceAll(kCachedPartName, source.name));
  }
  // Openings are named after the parts that cut them, which can be renamed without changing this part, so the
  // cached summary keeps canonical cut IDs and each report maps them back to the source cut and its display name.
  if (copy.cornerReach)
    copy.cornerReach = copy.cornerReach.map(reach => {
      const idx = canonicalIdToIndex.get(reach.ref);
      const realId = idx === undefined ? reach.ref : realCutIds[idx]!;
      return { ...reach, ref: options.cutName(realId) };
    });
  return { summary: copy, cacheHit };
}

function planToolpathSummary(
  normalized: EvaluatedCadPart,
  profile: ReturnType<typeof profileFeatures>,
  cornerRelief: number | undefined,
  requestedBit: number | undefined
): CadToolpathSummary {
  const bit = requestedBit ?? DEFAULT_SETTINGS.tools[0]!.diameter;
  const [w, h] = profile.size;
  const board: BoardRequest = {
    id: 'check',
    name: normalized.name,
    w: w + 2 * BOARD_MARGIN,
    h: h + 2 * BOARD_MARGIN,
    thickness: normalized.thickness,
    stockTop: normalized.thickness,
    holdDown: 'tabs',
    clearHoles: true,
    tabs: DEFAULT_TABS,
    parts: [{ id: 'part', partId: normalized.partId, name: normalized.name, x: BOARD_MARGIN, y: BOARD_MARGIN, rotated: false }],
    // Cuts from below come from a second side, after turning the board over, lined up by the camera as the app's default.
    ...(profile.turned && { flip: { registration: 'camera' as const } }),
  };
  const plan = planBoard(board, requestedBit === undefined ? {} : { tools: [{ ...DEFAULT_TOOL, diameter: requestedBit }] }, {
    part: () => ({ size: profile.size, features: profile.features, ...(cornerRelief && { cornerRelief }) }),
    underside: (_, rotated) => profile.turned?.(rotated ? 'y' : 'x') ?? profile.features,
  });
  const toBoard = (p: CadPoint) => ({ x: p.x + BOARD_MARGIN, y: p.y + BOARD_MARGIN });
  const cornerReach = cutPartsCornerReach(normalized, plan.path, toBoard, bit, id => id);
  return { bit, ...planSummary(plan), ...(cornerReach.length && { cornerReach }) };
}

/** A planned board's operations, time, CAM warnings, and what would block the job, side B included. */
export function planSummary(plan: PlanResult): Omit<CadToolpathSummary, 'bit'> {
  const sideB = plan.sideB;
  const operations = (from: PlanResult, prefix: string) =>
    from.ops.map(op => ({
      label: `${prefix}${op.label.replace(/^[^·]+ · /, '')}`,
      depth: round(op.zTop - op.zBottom),
      steps: op.depthSteps,
    }));
  return {
    minutes: Math.round((plan.timeMin + (sideB?.timeMin ?? 0)) * 10) / 10,
    operations: [...operations(plan, ''), ...(sideB ? operations(sideB, 'Side B: ') : [])],
    warnings: [...plan.warnings, ...(sideB?.warnings ?? [])],
    ...(plan.outlineNotches?.length && { uncut: plan.outlineNotches.map(({ part: _part, ...notches }) => notches) }),
    blocked: [
      ...plan.safety,
      ...(sideB?.safety ?? []),
      ...(plan.flip?.problem ? [plan.flip.problem] : []),
      ...(plan.timeline ?? []).filter(event => event.block).map(event => event.message),
      ...(plan.hold ?? []).filter(hold => !hold.ok).map(hold => `${hold.part} isn’t held by enough tabs.`),
      ...(plan.holdClash?.length ? ['The bit would hit a hold-down.'] : []),
    ],
  };
}
