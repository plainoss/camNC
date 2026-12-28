import { CamInputError, validateCamSettings, validateFeatures } from './validation';
import { areaD, type PathD, type PathsD } from 'clipper2-ts';
import { openPocketRegion, type PartFeatures } from './features';
import { cleanRegion, difference, intersect, minOf, offset, polyArea, union } from './geom';
import { geometryTolerances } from './accuracy';
import { finalizePlan } from './finalizePlan';
import { kVacuumSlug } from './settings';
import {
  DEFAULT_SETTINGS,
  type CamSettings,
  type HoleChoice,
  type HoleMiddle,
  type OutlineNotches,
  type Operation,
  type PartCam,
  type Tool,
} from './toolpathTypes';
import { offsetToleranceFor, components } from './passPlanning';
import { pocketOperation } from './pocketOperation';
import { profileOperation } from './profileOperation';
import { ballRoundOperation, roundoverBitFor, roundoverOperation } from './roundoverOperation';
import { loopNotches } from './outlineReach';
import { slopeFinishOperation } from './slopeFinish';
import { terraceOperations } from './terraceOperations';

export { DEFAULT_SETTINGS, DEFAULT_TOOL } from './toolpathTypes';
export type { CamSettings, HoleChoice, HoleMiddle, Operation, OutlineNotches, PartCam, Pass, Tool } from './toolpathTypes';
export {
  DEFAULT_CUT_THROUGH,
  defaultStepdown,
  MATERIALS,
  DEFAULT_TABS,
  DEFAULT_TAB_RAMP_ANGLE_DEG,
  type Material,
  type TabSettings,
} from './settings';
export { stepdownFor } from './passPlanning';
export { pocketOperation } from './pocketOperation';
export { placeTabs, profileOperation, type ProfileOperationOptions } from './profileOperation';

// ---- helpers ----

/** Split polygons-with-holes into components (outer + the holes inside it). */
const round2 = (v: number) => +v.toFixed(2);
const plural = (n: number, word: string) => (n === 1 ? `1 ${word}` : `${n} ${word}s`);

/**
 * What a pocket operation cuts, as the Model step names features: closed pockets and edge grooves (open to the
 * outline) that end at this floor, and the ones it only cuts the first part of (they go deeper later).
 */
function pocketTitle(f: PartFeatures, i: number, region: PathsD, top: number): string {
  const p = f.pockets[i]!;
  const depth = round2(f.thickness - p.floorZ);
  const deeper = f.pockets.slice(i + 1).flatMap(q => q.strictRegion);
  const n = { pockets: 0, grooves: 0, pocketsOn: 0, groovesOn: 0 };
  for (const c of components(region)) {
    if (polyArea(c) < 1) continue;
    // Its floor is here only where it doesn't go on to a deeper level.
    const own = intersect(c, p.strictRegion);
    const endsHere = polyArea(deeper.length ? difference(own, deeper) : own) > 1;
    const open = polyArea(difference(c, f.outlines)) > 0.01;
    const goesOn = !endsHere && deeper.length > 0 && polyArea(intersect(c, deeper)) > 1;
    n[open ? (goesOn ? 'groovesOn' : 'grooves') : goesOn ? 'pocketsOn' : 'pockets']++;
  }
  const grooveWord = (k: number) => (k > 1 ? `${k} edge grooves` : 'edge groove');
  const done = [n.pockets && `${plural(n.pockets, 'pocket')} ${depth} deep`, n.grooves && `${grooveWord(n.grooves)} ${depth} deep`];
  const onward = [n.pocketsOn && plural(n.pocketsOn, 'pocket'), n.groovesOn && grooveWord(n.groovesOn)].filter(Boolean);
  const what = [...done, onward.length && `${onward.join(' and ')} to ${depth}`].filter(Boolean);
  const from = top < f.thickness - 1e-6 ? `, from ${round2(f.thickness - top)}` : '';
  return what.length ? `${what.join(' + ')}${from}` : `Pocket ${depth} deep`;
}

// ---- operations ----

/** Where a bit of radius r can cut in a region. */
const reachOf = (region: PathsD, r: number, tolerance: number) => offset(offset(region, -r, tolerance), r, tolerance);

/** A bit fits a spot if it does at this share of its radius (it may be just as wide as the bit). */
const kNarrowSpotFit = 0.9;

/**
 * What a smaller bit should cut of a region, given what bigger bits `reached`: the spots it fits into whole, such as a
 * slot off a wider pocket. Rounded inside corners aren't: the bit doesn't fit into what they leave. The spots grow by
 * the bit's diameter into the rest of the region, so that the bit reaches all of them and leaves no wall where they join it.
 */
function narrowSpots(region: PathsD, reached: PathsD, tool: Tool, settings: CamSettings): PathsD {
  const r = tool.diameter / 2;
  const tolerance = geometryTolerances(settings.geometryTolerance, settings.sourceTolerance);
  const left = cleanRegion(difference(reachOf(region, r, tolerance.offset), reached), tolerance.cleanup, 0.5, tolerance.simplify);
  const spots = components(left).filter(c => offset(c, -kNarrowSpotFit * r, tolerance.offset).length > 0);
  if (!spots.length) return [];
  const grown = intersect(offset(spots.flat(), tool.diameter, tolerance.offset), region);
  return intersect(cleanRegion(grown, tolerance.cleanup, 0.05, tolerance.simplify), region);
}

/**
 * All operations for one flat board. Each feature uses the largest tool that fits, smaller ones then cut the narrow
 * spots of a pocket that it doesn't reach; operations are ordered smallest tool first, inner features (pockets high to
 * low, then holes) before the outline.
 */
/**
 * Only what cuts through: a part's through holes and outlines, no tabs (for the board's tab plan, which needs to know
 * what stock is left, not the pockets).
 */
export function throughCuts(features: PartFeatures, settings: Partial<CamSettings> = {}): Operation[] {
  const s: CamSettings = {
    ...DEFAULT_SETTINGS,
    ...settings,
    tabs: false,
    outlineFloor: undefined,
    profileEntry: 'plunge',
  };
  validateCamSettings(s);
  validateFeatures(features);
  const top = Math.max(s.stockTop ?? 0, features.levels[0]?.z ?? 0, features.thickness);
  const tools = [...s.tools].sort((a, b) => b.diameter - a.diameter);
  const fits = (region: PathsD) => (t: Tool) => offset(region, -t.diameter / 2, offsetToleranceFor(s)).length > 0;
  return [
    ...features.throughHoles.flatMap((h, i) => {
      const tool = tools.find(fits([h]));
      return tool ? [profileOperation(`Hole ${i + 1}`, h, top, tool, s, true)] : [];
    }),
    ...features.outlines.map((o, i) => profileOperation(`Outline ${i + 1}`, o, top, tools[0]!, s)),
  ];
}

/** A cut deeper than this many bit diameters gets a warning when the bit has no flute length: a long 1/8" bit has about 22 mm of flute. */
const kDeepCutDiameters = 7;

/**
 * Bits that go deeper than their flutes are long (from the stock top, the deepest cut of all their operations): the
 * shank would rub. A warning, not a stop: a library's flute length may be conservative.
 */
export function fluteWarnings(ops: Operation[], stockTop: number): string[] {
  const out: string[] = [];
  for (const tool of new Set(ops.map(o => o.tool))) {
    const zs = ops.filter(o => o.tool === tool).flatMap(o => o.passes.flatMap(p => p.pts.map(q => q[2])));
    if (!zs.length) continue;
    const depth = stockTop - minOf(zs);
    if (tool.fluteLength) {
      if (depth > tool.fluteLength + 1e-6)
        out.push(`bit D=${tool.diameter} cuts ${round2(depth)} mm deep from the stock top, its flutes are ${tool.fluteLength} mm long`);
    } else if (depth > kDeepCutDiameters * tool.diameter + 1e-6)
      // Without a flute length, a cut many diameters deep is still worth a look: small bits rarely reach that far.
      out.push(
        `bit D=${tool.diameter} cuts ${round2(depth)} mm deep from the stock top, over ${kDeepCutDiameters} times its diameter: check its flute length`
      );
  }
  return out;
}

/** The piece inside a through hole is worth a warning above this, mm² (50 x 50 mm). */
const kLooseSlugArea = 2500;
/** Clearing a hole's middle by itself is worth up to this many minutes; beyond, fixing the piece is quicker. */
const kClearMinutes = 3;

/** Board-only planning constraints; they never become job settings or posted plan metadata. */
interface PartPlanningContext {
  pocketClashes?: (operation: Operation) => boolean;
  containedPockets?: ReadonlySet<number>;
  /** Through holes occupied by nested child parts (checked even when `holeMiddles` is disabled). */
  occupiedHoles?: ReadonlySet<number>;
  /** Clear the middle of a hole where that's quick, and report every hole's middle in `holeMiddles`. */
  holeMiddles?: {
    choices?: Record<number, HoleChoice>;
    /** Holes with a hold point on their middle: never cleared. */
    screwed?: ReadonlySet<number>;
    /** Holes holding nested child parts: never cleared and never flagged loose. */
    occupied?: ReadonlySet<number>;
    /** How long an operation takes the machine. */
    minutes: (operation: Operation) => number;
  };
  /** Internal board-planning flag: `camBoard` runs `finalizePlan` once on the assembled board. */
  skipFinalize?: boolean;
}

const kClearings = new WeakMap<PathD, Map<string, { clearing: Operation; addMinutes: number }>>();
const kPocketOps = new WeakMap<PartFeatures['pockets'][number], Map<string, { outlines: PathsD; openHoles: PathsD; op: Operation }>>();

function sameRefs<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Pocket operations depend only on the pocket geometry, open holes, outlines (unless contained), top/floor Z, tool,
 * and non-outline cutting settings — identical across hold-down changes, part moves/rotations, and part copies.
 */
function cachedPocketOperation(
  pocket: PartFeatures['pockets'][number],
  outlines: PathsD,
  openHoles: PathsD,
  contained: boolean,
  name: string,
  region: PathsD,
  topZ: number,
  floorZ: number,
  tool: Tool,
  s: CamSettings,
  solid: PathsD | undefined
): Operation {
  const { tabs: _tabs, tools: _tools, blankFootprint: _blank, outlineFloor: _floor, outlineFinishAtRelease: _fin, ...cutting } = s;
  const key = JSON.stringify([name, topZ, floorZ, contained, tool, cutting]);
  let known = kPocketOps.get(pocket);
  if (!known) kPocketOps.set(pocket, (known = new Map()));
  const hit = known.get(key);
  if (hit && hit.outlines === outlines && sameRefs(hit.openHoles, openHoles)) return hit.op;
  const op = pocketOperation(name, region, topZ, floorZ, tool, s, solid);
  known.set(key, { outlines, openHoles, op });
  return op;
}

/**
 * The operation that clears a hole's middle, and how long it takes: the same for each copy of a part and each time its
 * board is planned, so kept with the hole. It stops short of the wall, half the bit's width: the hole's own contour
 * still cuts the wall the same way, and takes what's left.
 */
function clearingOf(hole: PathD, index: number, topZ: number, tool: Tool, s: CamSettings, minutes: (operation: Operation) => number) {
  const { tabs: _tabs, tools: _tools, blankFootprint: _blank, outlineFloor: _floor, ...cutting } = s;
  const key = JSON.stringify([index, topZ, tool, cutting]);
  let known = kClearings.get(hole);
  if (!known) kClearings.set(hole, (known = new Map()));
  let entry = known.get(key);
  if (!entry) {
    const region = offset([hole], -tool.diameter / 2, offsetToleranceFor(s));
    const clearing: Operation = {
      ...pocketOperation(`Hole ${index + 1} middle`, region, topZ, s.finalZ, tool, s),
      feature: 'hole',
      title: 'Middle of a through hole',
    };
    entry = { clearing, addMinutes: round2(minutes(clearing)) };
    known.set(key, entry);
  }
  return entry;
}

/**
 * What to do with the piece in the middle of a through hole, if the bit leaves one: its clearing operation, if it should
 * go.
 */
function planHoleMiddle(
  hole: PathD,
  index: number,
  topZ: number,
  tool: Tool,
  s: CamSettings,
  context: NonNullable<PartPlanningContext['holeMiddles']>
): { middle: HoleMiddle; clearing?: Operation } | null {
  if (context.occupied?.has(index)) return null;
  const tolerance = offsetToleranceFor(s);
  const piece = offset([hole], -tool.diameter, tolerance);
  if (!piece.length) return null;
  const [xs, ys] = [piece.flat().map(q => q.x), piece.flat().map(q => q.y)];
  const size = round2(Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)));
  const { clearing, addMinutes } = clearingOf(hole, index, topZ, tool, s, context.minutes);
  const choice = context.choices?.[index];
  const small = size <= kVacuumSlug;
  const cleared = !context.screwed?.has(index) && (choice ? choice === 'clear' : !small && addMinutes < kClearMinutes);
  const middle: HoleMiddle = {
    hole: index,
    size,
    addMinutes,
    state: context.screwed?.has(index) ? 'screwed' : cleared ? 'cleared' : small ? 'vacuum' : 'loose',
    ...(choice && { choice }),
  };
  return { middle, ...(cleared && { clearing }) };
}

/**
 * A through hole in a pocket's floor gets cut away anyway, so the bit may use its space, unless it's held by a screw. Without it, a counterbore
 * only a little wider than its screw hole leaves a ring narrower than the bit, and isn't cut at all.
 */
function withOpenHoles(pocket: PartFeatures['pockets'][number], holes: PathsD): PartFeatures['pockets'][number] {
  const outer = pocket.strictRegion.filter(path => areaD(path) > 0);
  const inside = holes.length && outer.length ? intersect(holes, outer) : [];
  return inside.length ? { ...pocket, strictRegion: union(pocket.strictRegion, inside) } : pocket;
}

export function camPart(features: PartFeatures, settings: Partial<CamSettings> = {}, context: PartPlanningContext = {}): PartCam {
  const s: CamSettings = { ...DEFAULT_SETTINGS, ...settings };
  validateCamSettings(s);
  validateFeatures(features);
  const top = Math.max(s.stockTop ?? 0, features.levels[0]?.z ?? 0, features.thickness);
  const tools = [...s.tools].sort((a, b) => b.diameter - a.diameter);
  const warnings: string[] = [];
  const ops: Operation[] = [];
  const holeMiddles: HoleMiddle[] = [];
  const outlineNotches: OutlineNotches[] = [];
  const needContained = new Set(context.containedPockets);
  const fits = (region: PathsD, inward: boolean) => (t: Tool) =>
    offset(region, (inward ? -1 : 1) * (t.diameter / 2), offsetToleranceFor(s)).length > 0;

  // Pockets come top-down and each region contains the deeper ones, so a pocket starts at the previous floor --
  // unless that floor was cleared by another (bigger) bit that couldn't reach into this one.
  let pocketTop = top;
  let prevTool: Tool | undefined;
  let previousContained = false;
  let previousRegion: PathsD | undefined;
  features.pockets.forEach((pocket, i) => {
    // A hole whose middle is screwed down or occupied by a nested part keeps that middle.
    const openHoles = features.throughHoles.filter(
      (_, hole) =>
        !context.holeMiddles?.screwed?.has(hole) && !context.holeMiddles?.occupied?.has(hole) && !context.occupiedHoles?.has(hole)
    );
    const p = withOpenHoles(pocket, openHoles);
    const contained = !!context.containedPockets?.has(i);
    // Open to the edge: run the bit 1mm past the edge into the waste, whatever its size. A bit only has to fit
    // that extended region (a 6mm bit cuts a 3.5mm rabbet).
    const openCache = new Map<number, PathsD>();
    const openFor = (t: Tool) => {
      if (contained) return p.strictRegion;
      let cached = openCache.get(t.diameter);
      if (!cached) {
        cached = openPocketRegion(features.outlines, p, t.diameter / 2 + 1, geometryTolerances(s.geometryTolerance, s.sourceTolerance));
        openCache.set(t.diameter, cached);
      }
      return cached;
    };
    const tool = tools.find(t => fits(openFor(t), true)(t));
    if (!tool) {
      if (contained)
        throw new CamInputError([{ field: `pockets[${i}]`, message: 'no tool fits a pocket path that clears neighboring parts' }]);
      return warnings.push(`pocket z=${p.floorZ}: no tool fits`);
    }
    const region = openFor(tool);
    // A contained higher pocket did not clear exterior waste for a lower open entry. Restart that new domain
    // from stock top; a deeper region entirely inside the cleared strict region can still reuse its floor.
    if ((prevTool && prevTool !== tool) || (previousContained && !contained && previousRegion && difference(region, previousRegion).length))
      pocketTop = top;
    prevTool = tool;
    const pocketOps: Operation[] = [
      {
        ...cachedPocketOperation(
          pocket,
          features.outlines,
          openHoles,
          contained,
          `Pocket ${i + 1} z=${p.floorZ}`,
          region,
          pocketTop,
          p.floorZ,
          tool,
          s,
          contained ? undefined : features.outlines
        ),
        title: pocketTitle(features, i, region, pocketTop),
      },
    ];
    let reached = reachOf(region, tool.diameter / 2, offsetToleranceFor(s));
    for (const small of tools.filter(t => t.diameter < tool.diameter)) {
      const spots = narrowSpots(openFor(small), reached, small, s);
      if (!spots.length) continue;
      // From the stock top: smaller bits go first, nothing has cleared these spots' surroundings yet.
      pocketOps.push({
        ...pocketOperation(
          `Pocket ${i + 1} z=${p.floorZ} narrow spots`,
          spots,
          top,
          p.floorZ,
          small,
          s,
          contained ? undefined : features.outlines
        ),
        title: `${plural(components(spots).length, 'narrow spot')} ${round2(features.thickness - p.floorZ)} deep`,
      });
      reached = union(reached, reachOf(spots, small.diameter / 2, offsetToleranceFor(s)));
    }
    if (context.pocketClashes && pocketOps.some(context.pocketClashes)) {
      if (contained)
        throw new CamInputError([
          { field: `pockets[${i}]`, message: 'a contained pocket path still reaches a neighboring part; move the parts farther apart' },
        ]);
      needContained.add(i);
    }
    if (contained) warnings.push(`Pocket ${i + 1}: Open-pocket path would reach a neighboring part; using a path inside the pocket`);
    ops.push(...pocketOps);
    // Only material on the part counts: what's left in the waste past an open edge comes away with the outline.
    const left = difference(p.strictRegion, reached);
    // Kept inside the pocket, the bit can't run past its open edge: name what that leaves apart from the corners.
    const atEdge = contained
      ? polyArea(left) -
        polyArea(
          difference(
            left,
            reachOf(
              openPocketRegion(features.outlines, p, tool.diameter / 2 + 1, geometryTolerances(s.geometryTolerance, s.sourceTolerance)),
              tool.diameter / 2,
              offsetToleranceFor(s)
            )
          )
        )
      : 0;
    if (atEdge > 1)
      warnings.push(
        `Pocket ${i + 1}: ${atEdge.toFixed(1)}mm² left along the open edge with D=${tool.diameter}: the path stays inside the pocket to keep clear of a neighboring part`
      );
    const uncut = polyArea(left) - atEdge;
    if (uncut > 1) warnings.push(`pocket z=${p.floorZ}: ${uncut.toFixed(1)}mm² left in corners/narrow spots with D=${tool.diameter}`);
    pocketTop = p.floorZ;
    previousContained = !!contained;
    previousRegion = region;
  });
  if (needContained.size > (context.containedPockets?.size ?? 0))
    return camPart(features, settings, { ...context, containedPockets: needContained });
  const steps = terraceOperations(features, top, tools, s, context.pocketClashes, warnings);
  ops.push(...steps.ops);
  // The steps' stairs finished with the ball end, once every flat bit has cut its steps.
  if (steps.ops.length && features.slopeSurface && s.roundBall) {
    const ball = s.roundBall;
    const r = ball.diameter / 2;
    // Past the part's edge the steps cleared the stock only a bit's radius and a millimetre out, and not at all where
    // a step was kept inside: the ball stays far enough in not to reach the stock beyond.
    const cleared = steps.keptInside ? 0 : Math.min(...steps.ops.map(op => op.tool.diameter / 2)) + 1;
    const finishWith = (inset: number) =>
      slopeFinishOperation(features.slopeSurface!, features.footprint, top, ball, s, inset > 0 ? inset + 0.1 : 0);
    let finish = finishWith(r - cleared);
    // Past the part's edge the ball would reach a neighboring part: keep it a radius inside, as the steps are.
    if (finish && !('problem' in finish) && context.pocketClashes?.(finish)) finish = finishWith(r);
    if (finish && 'problem' in finish) warnings.push(finish.problem);
    else if (finish && context.pocketClashes?.(finish))
      warnings.push('slope finish: the ball end would reach a neighboring part, so the slopes stay in steps; move the parts farther apart');
    else if (finish) ops.push({ ...finish, surfaceFinish: true });
  }
  if (s.cutThrough)
    features.throughHoles.forEach((h, i) => {
      const tool = tools.find(fits([h], true));
      if (!tool) return warnings.push(`through hole ${i + 1}: no tool fits`);
      // Inside a hole too: its one loop can't reach into narrow notches, or past a neck it can't pass.
      outlineNotches.push(...loopNotches(h, i, tool.diameter, offsetToleranceFor(s), true));
      const occupied = !!(context.holeMiddles?.occupied?.has(i) || context.occupiedHoles?.has(i));
      if (context.holeMiddles) {
        const planned = occupied ? null : planHoleMiddle(h, i, top, tool, s, context.holeMiddles);
        if (planned) holeMiddles.push(planned.middle);
        if (planned?.clearing) ops.push(planned.clearing);
        const tol = offsetToleranceFor(s);
        const clearedInterior =
          planned?.middle.state === 'cleared' && planned.clearing
            ? reachOf(offset([h], -tool.diameter / 2, tol), tool.diameter / 2, tol)
            : undefined;
        ops.push(profileOperation(`Hole ${i + 1}`, h, top, tool, s, true, clearedInterior?.length ? { clearedInterior } : undefined));
        if (planned?.middle.state === 'loose')
          warnings.push(
            `through hole ${i + 1}: the ${round2(planned.middle.size)} mm piece inside it comes loose on the last pass and can catch the bit. Tape it down, screw it down, or clear it (about ${Math.ceil(planned.middle.addMinutes)} min).`
          );
        return;
      }
      ops.push(profileOperation(`Hole ${i + 1}`, h, top, tool, s, true));
      // Nothing holds the piece in the middle (if the bit leaves one): free on the last lap, it can catch the bit.
      if (!occupied && Math.abs(polyArea([h])) > kLooseSlugArea && offset([h], -tool.diameter, offsetToleranceFor(s)).length) {
        const [xs, ys] = [h.map(q => q.x), h.map(q => q.y)];
        const size = `${round2(Math.max(...xs) - Math.min(...xs))} x ${round2(Math.max(...ys) - Math.min(...ys))} mm`;
        warnings.push(
          `through hole ${i + 1}: the ${size} piece inside it comes loose on the last pass and can catch the bit. Tape it down, or stop before the last pass and take it out.`
        );
      }
    });
  if (s.cutThrough)
    features.outlines.forEach((o, i) => {
      ops.push(profileOperation(`Outline ${i + 1}`, o, top, tools[0]!, s));
      // The outline's path bridges notches narrower than the bit, such as finger slots: they'd stay uncut.
      outlineNotches.push(...loopNotches(o, i, tools[0]!.diameter, offsetToleranceFor(s)));
    });
  // Edges the design rounds over, once the walls below them are cut: a roundover bit of the round's radius for each.
  const roundEntries = (features.rounds ?? []).map((round, i) => ({
    name: `Round over ${i + 1}`,
    round,
    // A roundover bit of the round's radius cuts it in one lap; otherwise a ball end finishes it in laps.
    bit: roundoverBitFor(round, s.roundoverBits) ?? s.roundBall,
    index: i,
  }));
  const ballRoundsCount = roundEntries.filter(
    entry => entry.bit?.shape === 'ball' && !(!s.cutThrough && entry.round.material === 'inside')
  ).length;
  const balls: Operation[] = [];
  for (const { name, round, bit, index } of roundEntries) {
    if (!bit) {
      warnings.push(`edge round ${index + 1}: no ${round2(round.radius)} mm roundover bit, so the edge stays sharp`);
      continue;
    }
    // An outline's wall is only there once it's cut through.
    if (!s.cutThrough && round.material === 'inside') {
      warnings.push(`edge round ${index + 1}: the outline isn't cut, so the edge stays sharp`);
      continue;
    }
    const op =
      bit.shape === 'ball'
        ? ballRoundOperation(name, round, bit, s, { separateLaps: ballRoundsCount >= 2 })
        : roundoverOperation(name, round, bit, s);
    if ('problem' in op) {
      warnings.push(op.problem);
      continue;
    }
    if (bit.shape === 'ball') balls.push(op);
    else ops.push(op);
  }
  ops.push(...interleavedRounds(balls));
  if (features.bottomFaces.length && s.cutThrough)
    warnings.push(`bottom-side features at z=${features.bottomFaces.map(b => b.z).join(', ')}: need a second (flipped) setup`);
  if (features.slopedArea > 1 && !features.terraces?.length)
    warnings.push(`${features.slopedArea.toFixed(0)}mm² of sloped faces ignored (not 2.5D)`);

  warnings.push(...ops.flatMap(op => op.warnings ?? []), ...fluteWarnings(ops, top));

  // Stable sort: smallest tool first, keeps pockets -> holes -> outline within a tool. Rounded edges come first, from
  // the face down, while the part is whole and held: their bit goes in once, before the flat bits. Sloped faces are
  // finished after every flat bit has cut its steps, and before the outlines free the part.
  const rounding = (op: Operation) => op.tool.shape === 'roundover' || op.tool.shape === 'ball';
  const finishing = ops.some(op => op.surfaceFinish);
  const stage = (op: Operation) => (op.surfaceFinish ? 2 : rounding(op) ? 0 : finishing && op.feature === 'outline' ? 3 : 1);
  const operations = ops
    .map((op, i) => ({ op, i }))
    .sort((a, b) => stage(a.op) - stage(b.op) || a.op.tool.diameter - b.op.tool.diameter || a.i - b.i)
    .map(x => x.op);
  const plan: PartCam = {
    stockTop: top,
    safeZ: top + s.safeHeight,
    retractZ: top + s.retractHeight,
    operations,
    warnings,
    ...(holeMiddles.length && { holeMiddles }),
    ...(outlineNotches.length && { outlineNotches }),
  };
  if (context.skipFinalize) return plan;
  return finalizePlan(plan, s, s.blankFootprint);
}

/**
 * A part's ball-end rounds as one operation per bit, their laps taken together from the face down: both sides of a
 * rim, outside and inside, go down side by side rather than one round to its foot and then the other.
 */
function interleavedRounds(rounds: Operation[]): Operation[] {
  if (rounds.length < 2) return rounds;
  const byTool = new Map<Tool, Operation[]>();
  for (const op of rounds) byTool.set(op.tool, [...(byTool.get(op.tool) ?? []), op]);
  return [...byTool.values()].map(ops => {
    if (ops.length < 2) return ops[0]!;
    // Lap k of each round in turn: each round's laps already run from its face down.
    const passes = Array.from({ length: Math.max(...ops.map(op => op.passes.length)) }, (_, k) =>
      ops.flatMap(op => (op.passes[k] ? [op.passes[k]!] : []))
    ).flat();
    const titles = [...new Set(ops.map(op => op.title))];
    return {
      ...ops[0]!,
      name: ops.map(op => op.name).join(' + '),
      title: titles.length === 1 ? `${titles[0]} ×${ops.length}` : titles.join(' + '),
      passes,
    };
  });
}
