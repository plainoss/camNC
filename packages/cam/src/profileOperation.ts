import { areaD, type PathD, type PathsD } from 'clipper2-ts';
import { validateCamSettings, validateDepthRange, validatePaths, validateTool } from './validation';
import { minOf, offset, pathLength, type Vec3 } from './geom';
import { applyTabMotion, repeatTabIntervals } from './tabMotion';
import type { TabSettings } from './settings';
import type { CamSettings, Operation, Pass, Tool } from './toolpathTypes';
import {
  type Loop,
  offsetToleranceFor,
  dist2,
  rotateToNearest,
  closeLoop,
  rampLoop,
  stepdownFor,
  depthLevels,
  cuttingWith,
  scheduledPass,
  finishRoles,
} from './passPlanning';
import { roughAroundNotches } from './roughNotches';

/** Start in the middle of the longest edge so lead-in marks don't land on a corner. */
function rotateToLongestEdge(loop: Loop): Loop {
  let best = 0,
    bl = -1;
  for (let i = 0; i < loop.length; i++) {
    const l = dist2(loop[i]!, loop[(i + 1) % loop.length]!);
    if (l > bl) {
      bl = l;
      best = i;
    }
  }
  const a = loop[best]!,
    b = loop[(best + 1) % loop.length]!;
  const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  return [mid, ...loop.slice(best + 1), ...loop.slice(0, best + 1)];
}

/** Move a contour's seam to a known point on it, retaining the exact previous XY pose. */
function contourFromPoint(loop: Loop, point: Vec3): Loop | undefined {
  const start = { x: point[0], y: point[1] };
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i]!,
      b = loop[(i + 1) % loop.length]!;
    if (start.x === a.x && start.y === a.y) return [start, ...loop.slice(i + 1), ...loop.slice(0, i)];
    const dx = b.x - a.x,
      dy = b.y - a.y,
      length2 = dx * dx + dy * dy;
    if (length2 === 0) continue;
    const t = ((start.x - a.x) * dx + (start.y - a.y) * dy) / length2;
    if (t < 0 || t > 1 || Math.hypot(a.x + t * dx - start.x, a.y + t * dy - start.y) > 1e-9) continue;
    if (start.x === b.x && start.y === b.y) {
      const next = (i + 1) % loop.length;
      return [start, ...loop.slice(next + 1), ...loop.slice(0, next)];
    }
    return [start, ...loop.slice(i + 1), ...loop.slice(0, i + 1)];
  }
  return undefined;
}

/** Tab intervals (arc length along `loop`) centered on the given points. */
function tabIntervals(loop: Vec3[], centers: { x: number; y: number }[], halfLen: number) {
  const cum = [0];
  for (let i = 1; i < loop.length; i++) cum.push(cum[i - 1]! + Math.hypot(loop[i]![0] - loop[i - 1]![0], loop[i]![1] - loop[i - 1]![1]));
  return centers.map(c => {
    let best = 0,
      bd = Infinity;
    for (let i = 1; i < loop.length; i++) {
      const [ax, ay] = loop[i - 1]!,
        [bx, by] = loop[i]!;
      const dx = bx - ax,
        dy = by - ay;
      const l2 = dx * dx + dy * dy;
      const t = l2 > 0 ? Math.max(0, Math.min(1, ((c.x - ax) * dx + (c.y - ay) * dy) / l2)) : 0;
      const d = (ax + t * dx - c.x) ** 2 + (ay + t * dy - c.y) ** 2;
      if (d < bd) {
        bd = d;
        best = cum[i - 1]! + t * Math.sqrt(l2);
      }
    }
    return [best - halfLen, best + halfLen] as const;
  });
}

/**
 * Raise the path to tabZ inside the given arc-length intervals (vertical steps at the borders). A step down goes into
 * uncut wood: at the plunge feed. `feeds` stays one per point; arc fitting only looks at runs of constant feed.
 */
function applyTabs(pass: Pass, intervals: (readonly [number, number])[], tabZ: number, plungeFeed: number): Pass {
  return applyTabMotion(pass, intervals, tabZ, plungeFeed);
}

/** Evenly spread tabs over the long straight runs of a loop. */
export function placeTabs(loop: Loop, tabs: TabSettings, tool: Tool): { x: number; y: number }[] {
  const per = pathLength(loop, true);
  const count = Math.max(tabs.minCount, Math.round(per / tabs.spacing));
  const minRun = tabs.width + 3 * tool.diameter;
  // Merge collinear segments into straight runs.
  const runs: { a: { x: number; y: number }; b: { x: number; y: number }; len: number }[] = [];
  const n = loop.length;
  for (let i = 0; i < n; i++) {
    const a = loop[i]!,
      b = loop[(i + 1) % n]!;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    const prev = runs[runs.length - 1];
    if (prev) {
      const c = ((prev.b.x - prev.a.x) * (b.y - a.y) - (prev.b.y - prev.a.y) * (b.x - a.x)) / (prev.len * len || 1);
      if (Math.abs(c) < 0.01 && prev.b === a) {
        prev.b = b;
        prev.len = Math.hypot(b.x - prev.a.x, b.y - prev.a.y);
        continue;
      }
    }
    runs.push({ a, b, len });
  }
  const long = runs.filter(r => r.len >= minRun);
  if (!long.length) return [];
  const counts = long.map(() => 0);
  for (let k = 0; k < count; k++) {
    let bi = 0;
    long.forEach((r, i) => {
      if (r.len / (counts[i]! + 1) > long[bi]!.len / (counts[bi]! + 1)) bi = i;
    });
    counts[bi] = (counts[bi] ?? 0) + 1;
  }
  return long.flatMap((r, i) =>
    Array.from({ length: counts[i]! }, (_, k) => {
      const t = (k + 1) / (counts[i]! + 1);
      return { x: r.a.x + t * (r.b.x - r.a.x), y: r.a.y + t * (r.b.y - r.a.y) };
    })
  );
}

/**
 * Outline profile: bounded roughing, a full-depth radial finish unless explicitly stepped, and deliberate entry motion.
 * `inside` = through hole (tool inside the loop).
 */
/** profileOperation's bit loops per shape (and bit radius, allowance, direction). */
const loopCache = new WeakMap<PathD, Map<string, { rough: Loop; final: Loop } | null>>();

export function profileOperation(
  name: string,
  loopShape: PathD,
  topZ: number,
  tool: Tool,
  settings: CamSettings,
  inside = false
): Operation {
  validateCamSettings(settings);
  validateTool(tool);
  validatePaths([loopShape], 'profile');
  const s = cuttingWith(tool, settings);
  const offsetTolerance = offsetToleranceFor(s);
  const r = tool.diameter / 2;
  const sign = inside ? -1 : 1;
  const shape = [inside ? [...loopShape].reverse() : loopShape];
  const one = (paths: PathsD) => paths.sort((a, b) => Math.abs(areaD(b)) - Math.abs(areaD(a)))[0];
  const orient = (p: PathD) => {
    // Clipper keeps the input orientation; outer loop CCW. Climb (material on the right) = CW around the part,
    // CCW inside a hole.
    const ccw = areaD(p) > 0;
    const wantCcw = inside === s.climb;
    return ccw === wantCcw ? p : [...p].reverse();
  };
  // The bit's loops around the shape: the costly part (Clipper offsets), the same for the board's tab plan and its
  // program, so kept per shape.
  const key = `${sign}:${r}:${s.leaveStock}:${s.climb}:${offsetTolerance}`;
  let loops = loopCache.get(loopShape)?.get(key);
  if (!loops) {
    const finalRaw = one(offset(shape, sign * r, offsetTolerance));
    const roughRaw = one(offset(shape, sign * (r + s.leaveStock), offsetTolerance));
    // A hole hardly wider than the bit has no room for the allowance: rough on the final path.
    // A notch just wider than the bit has no room for it either: rough on the final path there.
    const roughPath =
      roughRaw && finalRaw ? roughAroundNotches(finalRaw, roughRaw, s.leaveStock, inside, offsetTolerance) : (roughRaw ?? finalRaw);
    const rough = roughPath && rotateToLongestEdge(orient(roughPath));
    loops = rough && finalRaw ? { rough, final: rotateToNearest(orient(finalRaw), rough[0]!) } : null;
    if (!loopCache.has(loopShape)) loopCache.set(loopShape, new Map());
    loopCache.get(loopShape)!.set(key, loops);
  }
  const passes: Pass[] = [];
  if (!loops) return { name, kind: 'profile', feature: inside ? 'hole' : 'outline', tool, passes };
  const { rough, final } = loops;
  const warnings = new Set<string>();
  const sourceLoops = new WeakMap<Pass, { loop: Loop; start: number; zFrom: number }>();

  // A bottom skin (outlines only): the final pass stops there, and roughing never goes below it.
  const floorZ = inside ? s.finalZ : (s.outlineFloor ?? s.finalZ);
  const roughBottom = Math.min(topZ, Math.max(s.profileRoughBottom, floorZ));
  // Only a light skim: a depth-limited finish has to stay in the main program. Without roughing nothing would mark the skin.
  const finishAtRelease =
    !inside &&
    !!s.outlineFinishAtRelease &&
    s.outlineFloor !== undefined &&
    s.leaveStock > 0 &&
    s.profileFinishStepdown === undefined &&
    topZ - floorZ > 0.01;
  const profileStep = s.profileStepdown ?? stepdownFor(tool, s);
  validateDepthRange(topZ, floorZ, profileStep);
  if (s.profileFinishStepdown !== undefined) validateDepthRange(topZ, floorZ, s.profileFinishStepdown);
  // The strip under the roughing floor is a new axial cut, even with a light radial finish allowance.
  // With no wall stock, cut straight to the requested floor at the cutting feed. An explicit
  // finishing depth limit still controls the bottom strip independently of the radial allowance.
  const finishWithRoughing = s.leaveStock === 0 && s.profileFinishStepdown === undefined;
  const extendRoughing = !finishAtRelease && !finishWithRoughing && roughBottom - floorZ > profileStep + 1e-9;
  const roughTo = extendRoughing || finishAtRelease || finishWithRoughing ? floorZ : roughBottom;
  const roughLevels = topZ - roughTo > 0.01 ? depthLevels(topZ, roughTo, profileStep) : [];
  if (extendRoughing) roughLevels.pop();
  const append = (baseLoop: Loop, zFrom: number, z: number, feed: number, phase: 'rough' | 'finish') => {
    const requested = s.profileEntry ?? 'ramp';
    let loop = baseLoop;
    const previous = passes.at(-1)?.pts.at(-1);
    let pass: Pass;
    if (requested === 'plunge') {
      const pts = closeLoop(loop, z);
      pass = { pts, feeds: pts.map((_, i) => (i ? feed : s.plungeFeed)), link: 'retract', entry: 'plunge' };
    } else {
      // Begin the next depth at the prior lap's actual pose. The following descent is an explicit
      // slope/feed-limited cut, rather than a travel link assumed clear below the previous floor.
      if (previous?.[2] === zFrom) loop = contourFromPoint(baseLoop, previous) ?? baseLoop;
      pass = { ...rampLoop(loop, zFrom, z, { ...s, feed }, tool), entry: 'ramp' };
      if (pathLength(loop, true) < tool.diameter && zFrom > z) {
        pass.entry = 'plunge';
        warnings.add('Contour entry loop is too small for a ramp; using a bounded plunge');
      }
    }
    const record = (next: Pass, start: number, entryTop = zFrom) => {
      next.phase = phase;
      next.materialSide = s.climb ? 'right' : 'left';
      if (phase === 'finish') next = finishRoles(next);
      passes.push(next);
      sourceLoops.set(next, { loop, start, zFrom: entryTop });
    };
    pass.link = previous && previous.every((value, axis) => value === pass.pts[0]?.[axis]) ? 'direct' : 'retract';
    const atDepth = pass.pts.findIndex(p => Math.abs(p[2] - z) < 1e-8);
    if (pass.entry === 'ramp' && atDepth > 0 && atDepth < pass.pts.length - 1) {
      const entry = { ...pass, pts: pass.pts.slice(0, atDepth + 1), feeds: pass.feeds.slice(0, atDepth + 1) };
      const lap = { ...pass, pts: pass.pts.slice(atDepth), feeds: pass.feeds.slice(atDepth), link: 'direct' as const, entry: undefined };
      const start = pathLength(
        entry.pts.map(q => ({ x: q[0], y: q[1] })),
        false
      );
      record(entry, 0);
      record(lap, start, z);
    } else record(pass, 0);
  };
  let previousZ = topZ;
  for (const z of roughLevels) {
    append(rough, previousZ, z, s.feed, 'rough');
    previousZ = z;
  }
  const ffeed = s.finishFeed ?? s.feed * s.finalFeedFactor;
  const finishTop = s.leaveStock > 0 && s.profileFinishStepdown !== undefined ? topZ : previousZ;
  const finishLevels = s.profileFinishStepdown !== undefined ? depthLevels(finishTop, floorZ, s.profileFinishStepdown) : [floorZ];
  previousZ = finishTop;
  if (!finishAtRelease && !finishWithRoughing)
    for (const z of finishLevels) {
      append(final, previousZ, z, ffeed, 'finish');
      previousZ = z;
    }

  if (s.tabs && !inside) {
    const centers = s.tabs.centers ?? placeTabs(final, s.tabs, tool);
    const half = (s.tabs.width + tool.diameter) / 2;
    for (let i = 0; i < passes.length; i++) {
      const p = passes[i]!;
      if (minOf(p.pts.map(q => q[2])) >= s.tabs.height) continue;
      const { loop, start } = sourceLoops.get(p)!;
      const perimeter = pathLength(loop, true);
      const travel = pathLength(
        p.pts.map(q => ({ x: q[0], y: q[1] })),
        false
      );
      const intervals = repeatTabIntervals(
        tabIntervals(closeLoop(loop, 0), centers, half).map(([a, b]) => [a - start, b - start] as const),
        perimeter,
        travel
      );
      const updated = applyTabs(p, intervals, s.tabs.height, s.plungeFeed);
      passes[i] = updated;
      sourceLoops.set(updated, sourceLoops.get(p)!);
    }
  }
  const plannedPasses = passes.map(pass => scheduledPass(pass, s, tool, pass.phase === 'finish' ? 'finish' : 'cut'));
  return {
    name,
    kind: 'profile',
    feature: inside ? 'hole' : 'outline',
    tool,
    plungeFeed: s.plungeFeed,
    passes: plannedPasses,
    ...(finishAtRelease && {
      finishAtRelease: { loop: closeLoop(final, floorZ), approach: [rough[0]!.x, rough[0]!.y, floorZ] as Vec3 },
    }),
    ...(warnings.size ? { warnings: [...warnings] } : {}),
  };
}
