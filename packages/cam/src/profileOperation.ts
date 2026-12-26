import { areaD, type PathD, type PathsD } from 'clipper2-ts';
import { geometryTolerances, planAccuracy } from './accuracy';
import { validateCamSettings, validateDepthRange, validatePaths, validateTool } from './validation';
import { minOf, offset, pathLength, type Vec3 } from './geom';
import { applyTabMotion, repeatTabIntervals, type TabInterval } from './tabMotion';
import { DEFAULT_TAB_RAMP_ANGLE_DEG, type TabSettings } from './settings';
import type { CamSettings, Operation, Pass, Tool } from './toolpathTypes';
import {
  type Loop,
  offsetToleranceFor,
  dist2,
  rotateToNearest,
  closeLoop,
  minRampPerimeter,
  rampLoop,
  stepdownFor,
  depthLevels,
  cuttingWith,
  scheduledPass,
  finishRoles,
} from './passPlanning';
import { buildProfileLeadPass, buildProfileLeads } from './profileLeads';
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

/** Arc-length positions along closed `loop` at sharp corners (> 15 deg) and rounded-corner boundaries. */
function cornerPositions(loop: Loop): number[] {
  const verts: { x: number; y: number; s: number }[] = [];
  let acc = 0;
  for (let i = 0; i < loop.length; i++) {
    const p = loop[i]!;
    if (!verts.length) {
      verts.push({ x: p.x, y: p.y, s: 0 });
      continue;
    }
    const prev = verts.at(-1)!;
    const d = Math.hypot(p.x - prev.x, p.y - prev.y);
    if (d > 1e-9) {
      acc += d;
      verts.push({ x: p.x, y: p.y, s: acc });
    }
  }
  const close = verts.length > 1 ? Math.hypot(verts[0]!.x - verts.at(-1)!.x, verts[0]!.y - verts.at(-1)!.y) : 0;
  if (verts.length > 1 && close <= 1e-9) verts.pop();
  const m = verts.length;
  if (m < 3) return [];
  const edgeLen = new Array<number>(m);
  const turnDeg = new Array<number>(m);
  for (let i = 0; i < m; i++) {
    const p0 = verts[(i - 1 + m) % m]!;
    const p1 = verts[i]!;
    const p2 = verts[(i + 1) % m]!;
    const ux = p1.x - p0.x,
      uy = p1.y - p0.y,
      lu = Math.hypot(ux, uy);
    const vx = p2.x - p1.x,
      vy = p2.y - p1.y,
      lv = Math.hypot(vx, vy);
    edgeLen[i] = lv;
    const dot = lu > 1e-9 && lv > 1e-9 ? Math.max(-1, Math.min(1, (ux * vx + uy * vy) / (lu * lv))) : 1;
    turnDeg[i] = (Math.acos(dot) * 180) / Math.PI;
  }
  const corners: number[] = [];
  for (let i = 0; i < m; i++) {
    const t = turnDeg[i]!;
    if (t > 15) {
      corners.push(verts[i]!.s);
      continue;
    }
    if (t <= 2) continue;
    let fwdSum = t,
      fwdDist = 0;
    for (let step = 1; step < m; step++) {
      const idx = (i + step) % m;
      fwdDist += edgeLen[(i + step - 1) % m]!;
      if (fwdDist > 4) break;
      fwdSum += turnDeg[idx]!;
      if (fwdSum >= 25) break;
    }
    let backSum = t,
      backDist = 0;
    for (let step = 1; step < m; step++) {
      const idx = (i - step + m) % m;
      backDist += edgeLen[idx]!;
      if (backDist > 4) break;
      backSum += turnDeg[idx]!;
      if (backSum >= 25) break;
    }
    if (fwdSum >= 25 || backSum >= 25) corners.push(verts[i]!.s);
  }
  return corners;
}

const wrapMod = (d: number, per: number) => {
  const r = ((d % per) + per) % per;
  return per - r < 1e-9 ? 0 : r;
};

function rotateLoopToArcLength(loop: Loop, sTarget: number): Loop {
  const per = pathLength(loop, true);
  if (per <= 1e-9 || loop.length < 2) return loop;
  const target = wrapMod(sTarget, per);
  if (target <= 1e-9) return loop;
  let acc = 0;
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i]!,
      b = loop[(i + 1) % loop.length]!;
    const seg = Math.hypot(b.x - a.x, b.y - a.y);
    if (acc + seg >= target - 1e-9 || i === loop.length - 1) {
      const t = seg > 0 ? Math.max(0, Math.min(1, (target - acc) / seg)) : 0;
      const start = { x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) };
      const rest = [...loop.slice(i + 1), ...loop.slice(0, i + 1)];
      if (rest.length && dist2(rest[rest.length - 1]!, start) < 1e-12) rest.pop();
      if (rest.length && dist2(rest[0]!, start) < 1e-12) rest.shift();
      return [start, ...rest];
    }
    acc += seg;
  }
  return loop;
}

function normalizeCircleIntervals(intervals: readonly [number, number][], per: number): [number, number][] {
  const split: [number, number][] = [];
  for (const [a, b] of intervals) {
    if (!(b > a)) continue;
    if (b - a >= per - 1e-9) return [[0, per]];
    const lo = wrapMod(a, per);
    const len = b - a;
    if (lo + len <= per + 1e-9) split.push([lo, Math.min(per, lo + len)]);
    else {
      split.push([lo, per]);
      split.push([0, lo + len - per]);
    }
  }
  split.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const merged: [number, number][] = [];
  for (const [a, b] of split) {
    const prev = merged.at(-1);
    if (prev && a <= prev[1] + 1e-9) prev[1] = Math.max(prev[1], b);
    else merged.push([a, b]);
  }
  return merged;
}

function circleComplement(blocked: readonly [number, number][], per: number): { start: number; end: number; len: number }[] {
  if (!blocked.length) return [{ start: 0, end: per, len: per }];
  if (blocked.length === 1 && blocked[0]![0] <= 1e-9 && blocked[0]![1] >= per - 1e-9) return [];
  const gaps: [number, number][] = [];
  let cursor = 0;
  for (const [a, b] of blocked) {
    if (a > cursor + 1e-9) gaps.push([cursor, a]);
    cursor = Math.max(cursor, b);
  }
  if (per > cursor + 1e-9) gaps.push([cursor, per]);
  if (!gaps.length) return [];
  if (gaps.length > 1 && gaps[0]![0] <= 1e-9 && gaps.at(-1)![1] >= per - 1e-9) {
    const first = gaps.shift()!;
    const last = gaps.pop()!;
    gaps.push([last[0], per + first[1]]);
  }
  return gaps.map(([start, end]) => ({ start, end, len: end - start }));
}

function selectClearSeamArcLength(loop: Loop, centers: { x: number; y: number }[], half: number, rampMargin: number): number | undefined {
  const per = pathLength(loop, true);
  if (per <= 1e-9 || loop.length < 2) return undefined;
  const tabBlockedRaw: [number, number][] = tabIntervals(closeLoop(loop, 0), centers, half).map(([a, b]) => [
    a - rampMargin,
    b + rampMargin,
  ]);
  const tabBlocked = normalizeCircleIntervals(tabBlockedRaw, per);
  const tabGaps = circleComplement(tabBlocked, per);
  if (!tabGaps.length) return undefined;

  const corners = cornerPositions(loop);
  const cornerClear = 0.05 + rampMargin;
  const safeBlocked = normalizeCircleIntervals(
    [...tabBlocked, ...corners.map((c): [number, number] => [c - cornerClear, c + cornerClear])],
    per
  );
  const safeGaps = circleComplement(safeBlocked, per);

  const runs: { a: { x: number; y: number }; b: { x: number; y: number }; start: number; end: number; len: number }[] = [];
  let acc = 0;
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i]!,
      b = loop[(i + 1) % loop.length]!;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    const segStart = acc;
    acc += len;
    if (len <= 1e-9) continue;
    const prev = runs[runs.length - 1];
    if (prev) {
      const dx1 = prev.b.x - prev.a.x,
        dy1 = prev.b.y - prev.a.y;
      const dx2 = b.x - a.x,
        dy2 = b.y - a.y;
      const c = (dx1 * dy2 - dy1 * dx2) / (prev.len * len || 1);
      const dot = dx1 * dx2 + dy1 * dy2;
      if (Math.abs(c) < 0.01 && dot > 0 && Math.hypot(prev.b.x - a.x, prev.b.y - a.y) <= 1e-9) {
        prev.b = b;
        prev.end = acc;
        prev.len = prev.end - prev.start;
        continue;
      }
    }
    runs.push({ a, b, start: segStart, end: acc, len });
  }
  if (runs.length > 1) {
    const first = runs[0]!;
    const last = runs[runs.length - 1]!;
    const dx1 = last.b.x - last.a.x,
      dy1 = last.b.y - last.a.y;
    const dx2 = first.b.x - first.a.x,
      dy2 = first.b.y - first.a.y;
    const c = (dx1 * dy2 - dy1 * dx2) / (last.len * first.len || 1);
    const dot = dx1 * dx2 + dy1 * dy2;
    if (Math.hypot(last.b.x - first.a.x, last.b.y - first.a.y) <= 1e-9 && Math.abs(c) < 0.01 && dot > 0) {
      first.a = last.a;
      first.start = last.start;
      first.end = per + first.end;
      first.len = first.end - first.start;
      runs.pop();
    }
  }

  const turnDeg = (
    u: { a: { x: number; y: number }; b: { x: number; y: number } },
    v: { a: { x: number; y: number }; b: { x: number; y: number } }
  ) => {
    const ux = u.b.x - u.a.x,
      uy = u.b.y - u.a.y,
      lu = Math.hypot(ux, uy);
    const vx = v.b.x - v.a.x,
      vy = v.b.y - v.a.y,
      lv = Math.hypot(vx, vy);
    const dot = lu > 1e-9 && lv > 1e-9 ? Math.max(-1, Math.min(1, (ux * vx + uy * vy) / (lu * lv))) : 1;
    return (Math.acos(dot) * 180) / Math.PI;
  };
  const straightRuns = runs.filter((r, i) => {
    if (r.len >= 5) return true;
    if (runs.length < 2) return true;
    const prev = runs[(i - 1 + runs.length) % runs.length]!;
    const next = runs[(i + 1) % runs.length]!;
    return turnDeg(prev, r) > 15 || turnDeg(r, next) > 15;
  });

  if (safeGaps.length && straightRuns.length) {
    let bestLen = 1e-6;
    let bestMid: number | undefined;
    for (const gap of safeGaps) {
      for (const run of straightRuns) {
        for (const shift of [-per, 0, per]) {
          const lo = Math.max(gap.start, run.start + shift);
          const hi = Math.min(gap.end, run.end + shift);
          if (hi - lo > bestLen) {
            bestLen = hi - lo;
            bestMid = wrapMod((lo + hi) / 2, per);
          }
        }
      }
    }
    if (bestMid !== undefined) return bestMid;
  }

  const widest = tabGaps.reduce((a, b) => (b.len > a.len ? b : a));
  return wrapMod((widest.start + widest.end) / 2, per);
}

/**
 * Raise the path to tabZ inside the given arc-length intervals (vertical steps or sloped ramps at the borders). A step
 * or ramp down goes into uncut wood: at the plunge feed. `feeds` stays one per point; arc fitting only looks at runs of
 * constant feed.
 */
function applyTabs(
  pass: Pass,
  intervals: readonly (readonly [number, number] | TabInterval)[],
  tabZ: number,
  plungeFeed: number,
  rampAngleDeg?: number
): Pass {
  return applyTabMotion(pass, intervals, tabZ, plungeFeed, { rampAngleDeg });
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
    if (len <= 1e-9) continue;
    const prev = runs[runs.length - 1];
    if (prev) {
      const dx1 = prev.b.x - prev.a.x,
        dy1 = prev.b.y - prev.a.y;
      const dx2 = b.x - a.x,
        dy2 = b.y - a.y;
      const c = (dx1 * dy2 - dy1 * dx2) / (prev.len * len || 1);
      const dot = dx1 * dx2 + dy1 * dy2;
      if (Math.abs(c) < 0.01 && dot > 0 && Math.hypot(prev.b.x - a.x, prev.b.y - a.y) <= 1e-9) {
        prev.b = b;
        prev.len = Math.hypot(b.x - prev.a.x, b.y - prev.a.y);
        continue;
      }
    }
    runs.push({ a, b, len });
  }
  if (runs.length > 1) {
    const first = runs[0]!;
    const last = runs[runs.length - 1]!;
    const dx1 = last.b.x - last.a.x,
      dy1 = last.b.y - last.a.y;
    const dx2 = first.b.x - first.a.x,
      dy2 = first.b.y - first.a.y;
    const crossUnit = (dx1 * dy2 - dy1 * dx2) / (last.len * first.len || 1);
    const dot = dx1 * dx2 + dy1 * dy2;
    if (Math.hypot(last.b.x - first.a.x, last.b.y - first.a.y) <= 1e-9 && Math.abs(crossUnit) < 0.01 && dot > 0) {
      first.a = last.a;
      first.len = Math.hypot(first.b.x - first.a.x, first.b.y - first.a.y);
      runs.pop();
    }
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

export interface ProfileOperationOptions {
  clearedInterior?: PathsD;
}

export function profileOperation(
  name: string,
  loopShape: PathD,
  topZ: number,
  tool: Tool,
  settings: CamSettings,
  inside = false,
  options?: ProfileOperationOptions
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
  let roughLoop = rough;
  let finalLoop = final;
  const warnings = new Set<string>();
  const sourceLoops = new WeakMap<Pass, { loop: Loop; start: number; zFrom: number }>();

  // A bottom skin (outlines only): the final pass stops there, and roughing never goes below it.
  const floorZ = inside ? s.finalZ : (s.outlineFloor ?? s.finalZ);
  const tabRampAngleDeg = s.tabs ? (s.tabs.rampAngleDeg ?? DEFAULT_TAB_RAMP_ANGLE_DEG) : DEFAULT_TAB_RAMP_ANGLE_DEG;
  const fullDrop = s.tabs ? Math.max(0, s.tabs.height - floorZ) : 0;
  const rampMargin = tabRampAngleDeg >= 90 ? 0 : fullDrop / Math.tan((tabRampAngleDeg * Math.PI) / 180);
  const tabHalf = s.tabs ? (s.tabs.width + tool.diameter) / 2 : 0;
  const tabCenters = s.tabs && !inside ? (s.tabs.centers ?? placeTabs(finalLoop, s.tabs, tool)) : [];
  if (s.tabs && !inside && !s.tabs.centers && tabCenters.length > 0) {
    const collidesWithSeam = (loop: Loop) => {
      const per = pathLength(loop, true);
      if (per <= 1e-9) return false;
      return tabIntervals(closeLoop(loop, 0), tabCenters, tabHalf).some(([a, b]) => {
        const mid = wrapMod((a + b) / 2, per);
        return Math.min(mid, per - mid) <= tabHalf + rampMargin + 1e-3;
      });
    };
    if (collidesWithSeam(finalLoop) || collidesWithSeam(roughLoop)) {
      const nextStart = selectClearSeamArcLength(finalLoop, tabCenters, tabHalf, rampMargin);
      if (nextStart !== undefined) {
        finalLoop = rotateLoopToArcLength(finalLoop, nextStart);
        roughLoop = rotateToNearest(roughLoop, finalLoop[0]!);
      }
    }
  }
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
      if (pathLength(loop, true) < minRampPerimeter(tool) && zFrom > z) {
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
  const clearedInterior = inside && options?.clearedInterior?.length ? options.clearedInterior : undefined;
  const { budget } = planAccuracy(s.geometryTolerance, s.sourceTolerance);
  const pathTolerance = budget.fitting + budget.outputRounding + budget.controllerRounding;
  const leadTolerance = geometryTolerances(s.geometryTolerance, s.sourceTolerance).lead;
  const roughLead =
    clearedInterior && roughLevels.length
      ? buildProfileLeads({
          loop: roughLoop,
          toolRadius: r,
          offsetTolerance,
          pathTolerance,
          leadTolerance,
          clearedInterior,
          inside,
        })
      : undefined;

  let previousZ = topZ;
  for (const z of roughLevels) {
    if (roughLead) {
      const previous = passes.at(-1)?.pts.at(-1);
      const canDirect =
        !!previous &&
        roughLead.directDropSafe &&
        Math.abs(previous[2] - previousZ) <= 1e-9 &&
        Math.hypot(previous[0] - roughLead.leadEnd.x, previous[1] - roughLead.leadEnd.y) <= 1e-9;
      passes.push(
        buildProfileLeadPass(roughLead, {
          z,
          prevZ: previousZ,
          feed: s.feed,
          phase: 'rough',
          settings: s,
          link: canDirect ? 'direct' : 'retract',
        })
      );
    } else {
      append(roughLoop, previousZ, z, s.feed, 'rough');
    }
    previousZ = z;
  }
  const ffeed = s.finishFeed ?? s.feed * s.finalFeedFactor;
  const finishTop = s.leaveStock > 0 && s.profileFinishStepdown !== undefined ? topZ : previousZ;
  const finishLevels = s.profileFinishStepdown !== undefined ? depthLevels(finishTop, floorZ, s.profileFinishStepdown) : [floorZ];
  previousZ = finishTop;
  if (!finishAtRelease && !finishWithRoughing) {
    const finalLead =
      clearedInterior && finishLevels.length
        ? buildProfileLeads({
            loop: finalLoop,
            toolRadius: r,
            offsetTolerance,
            pathTolerance,
            leadTolerance,
            clearedInterior,
            inside,
          })
        : undefined;
    const kerfLead =
      !clearedInterior && !s.tabs && s.leaveStock >= 0.4 && s.leaveStock <= r && finishTop - floorZ <= 1e-6 && finishLevels.length > 0
        ? buildProfileLeads({
            loop: finalLoop,
            toolRadius: r,
            offsetTolerance,
            pathTolerance,
            leadTolerance,
            roughLoop,
            leaveStock: s.leaveStock,
            inside,
          })
        : undefined;
    const finishLead = finalLead ?? kerfLead;
    for (let fi = 0; fi < finishLevels.length; fi++) {
      const z = finishLevels[fi]!;
      if (finishLead) {
        const previous = passes.at(-1)?.pts.at(-1);
        // Always retract when switching from roughing to finish (or when leadStart shifts by leaveStock).
        const canDirect =
          fi > 0 &&
          !!previous &&
          finishLead.directDropSafe &&
          Math.abs(previous[2] - previousZ) <= 1e-9 &&
          Math.hypot(previous[0] - finishLead.leadEnd.x, previous[1] - finishLead.leadEnd.y) <= 1e-9;
        passes.push(
          buildProfileLeadPass(finishLead, {
            z,
            prevZ: previousZ,
            feed: ffeed,
            phase: 'finish',
            settings: s,
            link: canDirect ? 'direct' : 'retract',
          })
        );
      } else {
        append(finalLoop, previousZ, z, ffeed, 'finish');
      }
      previousZ = z;
    }
  }

  if (s.tabs && !inside) {
    const centers = tabCenters;
    const half = tabHalf;
    for (let i = 0; i < passes.length; i++) {
      const p = passes[i]!;
      const passMinZ = minOf(p.pts.map(q => q[2]));
      if (passMinZ >= s.tabs.height) continue;
      const { loop, start } = sourceLoops.get(p)!;
      const perimeter = pathLength(loop, true);
      const travel = pathLength(
        p.pts.map(q => ({ x: q[0], y: q[1] })),
        false
      );
      const corners = tabRampAngleDeg < 90 ? cornerPositions(loop) : [];
      const passScale = fullDrop > 0 ? Math.max(0, s.tabs.height - passMinZ) / fullDrop : 1;
      const baseIntervals: TabInterval[] = tabIntervals(closeLoop(loop, 0), centers, half).map(([a, b]) => {
        if (tabRampAngleDeg >= 90 || !corners.length) return { start: a - start, end: b - start };
        const backDist = Math.min(...corners.map(c => wrapMod(a - c, perimeter)));
        const fwdDist = Math.min(...corners.map(c => wrapMod(c - b, perimeter)));
        const leftClear = backDist <= 0.05 ? 0 : backDist - 0.05;
        const rightClear = fwdDist <= 0.05 ? 0 : fwdDist - 0.05;
        return {
          start: a - start,
          end: b - start,
          ...(leftClear < rampMargin && { leftRamp: leftClear * passScale }),
          ...(rightClear < rampMargin && { rightRamp: rightClear * passScale }),
        };
      });
      const intervals = repeatTabIntervals(baseIntervals, perimeter, travel, rampMargin);
      const updated = applyTabs(p, intervals, s.tabs.height, s.plungeFeed, tabRampAngleDeg);
      passes[i] = updated;
      sourceLoops.set(updated, sourceLoops.get(p)!);
    }
    for (let i = 1; i < passes.length; i++) {
      const prevEnd = passes[i - 1]!.pts.at(-1);
      const curStart = passes[i]!.pts[0];
      if (
        prevEnd &&
        curStart &&
        passes[i]!.link === 'direct' &&
        Math.hypot(curStart[0] - prevEnd[0], curStart[1] - prevEnd[1]) <= 1e-9 &&
        Math.abs(curStart[2] - prevEnd[2]) <= 1e-6
      )
        passes[i]!.pts[0] = [...prevEnd];
    }
  }
  const plannedPasses = passes.map(pass =>
    scheduledPass(pass, s, tool, pass.phase === 'finish' ? 'finish' : 'cut', {
      compensateArcWallFeed: inside || pass.phase === 'finish',
    })
  );
  return {
    name,
    kind: 'profile',
    feature: inside ? 'hole' : 'outline',
    tool,
    plungeFeed: s.plungeFeed,
    passes: plannedPasses,
    ...(finishAtRelease && {
      finishAtRelease: { loop: closeLoop(finalLoop, floorZ), approach: [roughLoop[0]!.x, roughLoop[0]!.y, floorZ] as Vec3 },
    }),
    ...(warnings.size ? { warnings: [...warnings] } : {}),
  };
}
