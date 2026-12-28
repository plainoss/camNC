import { areaD, pointInPolygonD, PointInPolygonResult, type PathD, type PathsD } from 'clipper2-ts';
import { CamInputError, validateDepthRange } from './validation';
import { pathLength, type Vec3 } from './geom';
import { applyFeedPolicy, type MotionRole } from './motion';
import { geometryTolerances } from './accuracy';
import { defaultStepdown } from './settings';
import type { CamSettings, Pass, Tool } from './toolpathTypes';

export type Loop = PathD;

export const offsetToleranceFor = (settings: CamSettings) =>
  geometryTolerances(settings.geometryTolerance, settings.sourceTolerance).offset;

export const dist2 = (a: { x: number; y: number }, b: { x: number; y: number }) => (a.x - b.x) ** 2 + (a.y - b.y) ** 2;

/** Start the loop at the point on it (vertex or edge) nearest to p. */
export function rotateToNearest(loop: Loop, p: { x: number; y: number }): Loop {
  let best = 0,
    bd = Infinity,
    bq = loop[0]!;
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i]!,
      b = loop[(i + 1) % loop.length]!;
    const dx = b.x - a.x,
      dy = b.y - a.y,
      l2 = dx * dx + dy * dy;
    const t = l2 > 0 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2)) : 0;
    const q = { x: a.x + t * dx, y: a.y + t * dy };
    const d = dist2(p, q);
    if (d < bd) {
      bd = d;
      best = i;
      bq = q;
    }
  }
  const rest = [...loop.slice(best + 1), ...loop.slice(0, best + 1)];
  // Avoid a zero-length first segment when the nearest point is a vertex.
  if (rest.length && dist2(rest[rest.length - 1]!, bq) < 1e-12) rest.pop();
  if (rest.length && dist2(rest[0]!, bq) < 1e-12) rest.shift();
  return [bq, ...rest];
}

function validateFiniteLoop(loop: Loop, caller: string): void {
  if (loop.length < 2) throw new Error(`${caller} requires a loop with at least 2 vertices`);
  for (let i = 0; i < loop.length; i++) {
    const p = loop[i]!;
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) throw new Error(`${caller} requires finite loop vertices`);
  }
}

function closestOnLoop(loop: Loop, p: { x: number; y: number }) {
  let seg = 0,
    t = 0,
    q = loop[0]!,
    bd = Infinity,
    s = 0,
    acc = 0;
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i]!,
      b = loop[(i + 1) % loop.length]!;
    const dx = b.x - a.x,
      dy = b.y - a.y,
      l2 = dx * dx + dy * dy;
    const ti = l2 > 0 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2)) : 0;
    const qi = ti === 0 ? a : ti === 1 ? b : { x: a.x + ti * dx, y: a.y + ti * dy };
    const d = dist2(p, qi);
    const len = Math.sqrt(l2);
    if (d < bd) {
      bd = d;
      seg = i;
      t = ti;
      q = qi;
      s = acc + ti * len;
    }
    acc += len;
  }
  return { seg, t, q, s, per: acc };
}

/** Rotate a closed loop backward by `backLen` along its perimeter so a forward traversal of `backLen` lands at `loop[0]`. */
export function rotateLoopBack(loop: Loop, backLen: number): Loop {
  if (!Number.isFinite(backLen)) throw new Error('rotateLoopBack requires a finite backLen');
  validateFiniteLoop(loop, 'rotateLoopBack');
  if (backLen <= 0) return loop;
  const per = pathLength(loop, true);
  if (per <= 1e-9) return loop;
  const rem = backLen % per;
  if (rem <= 1e-12 || per - rem <= 1e-12) return loop;
  const walkLen = per - rem;
  let acc = 0;
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i]!,
      b = loop[(i + 1) % loop.length]!;
    const seg = Math.hypot(b.x - a.x, b.y - a.y);
    if (acc + seg >= walkLen || i === loop.length - 1) {
      const t = seg > 0 ? Math.max(0, Math.min(1, (walkLen - acc) / seg)) : 0;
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

/** Extend a completed closed-loop pass along the shorter arc of `loop` at `z` to the projection of `target`. */
export function extendPassAlongLoopTo(pass: Pass, loop: Loop, z: number, target: { x: number; y: number }, feed: number): Pass {
  if (!Number.isFinite(z)) throw new Error('extendPassAlongLoopTo requires a finite z');
  if (!Number.isFinite(feed) || feed <= 0) throw new Error('extendPassAlongLoopTo requires a positive finite feed');
  if (!Number.isFinite(target.x) || !Number.isFinite(target.y)) throw new Error('extendPassAlongLoopTo requires a finite target');
  validateFiniteLoop(loop, 'extendPassAlongLoopTo');
  if (pass.pts.length === 0) throw new Error('extendPassAlongLoopTo requires a nonempty pass');
  if (pass.feeds.length !== pass.pts.length) throw new Error('extendPassAlongLoopTo requires feeds to match pts length');
  if (pass.roles && pass.roles.length !== pass.pts.length) throw new Error('extendPassAlongLoopTo requires roles to match pts length');
  for (let i = 0; i < pass.pts.length; i++) {
    const p = pass.pts[i]!;
    if (p.length !== 3 || !Number.isFinite(p[0]) || !Number.isFinite(p[1]) || !Number.isFinite(p[2]))
      throw new Error('extendPassAlongLoopTo requires finite pass points');
  }
  const lastPt = pass.pts[pass.pts.length - 1]!;
  const endXY = { x: lastPt[0], y: lastPt[1] };
  const endProj = closestOnLoop(loop, endXY);
  const tgtProj = closestOnLoop(loop, target);
  if (dist2(endXY, tgtProj.q) < 1e-12) return pass;
  const per = endProj.per;
  const waypoints: { x: number; y: number }[] = [];
  if (per > 1e-9) {
    const fwdLen = (((tgtProj.s - endProj.s) % per) + per) % per;
    const bwdLen = per - fwdLen;
    if (dist2(endProj.q, tgtProj.q) >= 1e-12 && Math.min(fwdLen, bwdLen) > 1e-9) {
      const n = loop.length;
      if (fwdLen <= bwdLen) {
        const steps = (tgtProj.seg - endProj.seg + n) % n || (endProj.t > tgtProj.t ? n : 0);
        for (let m = 1; m <= steps; m++) waypoints.push(loop[(endProj.seg + m) % n]!);
      } else {
        const steps = (endProj.seg - tgtProj.seg + n) % n || (endProj.t < tgtProj.t ? n : 0);
        for (let m = 0; m < steps; m++) waypoints.push(loop[(endProj.seg - m + n) % n]!);
      }
    }
  }
  waypoints.push(tgtProj.q);
  const pts = [...pass.pts];
  const feeds = [...pass.feeds];
  const roles = pass.roles ? [...pass.roles] : undefined;
  const appendRole: MotionRole = pass.phase === 'finish' ? 'finish' : 'cut';
  for (const w of waypoints) {
    const prev = pts[pts.length - 1]!;
    if (Math.hypot(w.x - prev[0], w.y - prev[1]) < 1e-9) continue;
    pts.push([w.x, w.y, z]);
    feeds.push(feed);
    if (roles) roles.push(appendRole);
  }
  return roles ? { ...pass, pts, feeds, roles } : { ...pass, pts, feeds };
}

export const closeLoop = (loop: Loop, z: number): Vec3[] => [...loop, loop[0]!].map(p => [p.x, p.y, z]);

/** Minimum closed-loop perimeter for helical ramping; smaller loops fall back to a plunge. */
export const minRampPerimeter = (tool: Tool): number => Math.max(1.0, tool.diameter * 0.25);

/** Ramp down along a closed loop from zFrom to zTo, then one full lap at zTo. Plunges if the loop is tiny. */
export function rampLoop(loop: Loop, zFrom: number, zTo: number, s: CamSettings, tool: Tool): Pass {
  const per = pathLength(loop, true);
  const pts: Vec3[] = [];
  const feeds: number[] = [];
  const start = loop[0]!;
  if (per < minRampPerimeter(tool) || zFrom <= zTo) {
    pts.push([start.x, start.y, zTo]);
    feeds.push(s.plungeFeed);
  } else {
    const rampLen = (zFrom - zTo) / Math.tan((s.rampAngleDeg * Math.PI) / 180);
    if (Math.ceil(rampLen / per) * loop.length > 100_000)
      throw new CamInputError([{ field: 'rampAngleDeg', message: 'would require more than 100000 entry segments' }]);
    pts.push([start.x, start.y, zFrom]);
    feeds.push(s.plungeFeed);
    let travelled = 0;
    const closed = [...loop, start];
    outer: for (;;) {
      for (let i = 1; i < closed.length; i++) {
        const a = closed[i - 1]!,
          b = closed[i]!;
        const seg = Math.hypot(b.x - a.x, b.y - a.y);
        if (travelled + seg >= rampLen) {
          const t = (rampLen - travelled) / seg;
          const bottom: Vec3 = [a.x + t * (b.x - a.x), a.y + t * (b.y - a.y), zTo];
          pts.push(bottom);
          feeds.push(s.feed);
          // Continue from here for a full lap at depth, back to where the ramp reached the bottom.
          for (const p of [...closed.slice(i, closed.length - 1), ...closed.slice(0, i)]) {
            pts.push([p.x, p.y, zTo]);
            feeds.push(s.feed);
          }
          pts.push([...bottom]);
          feeds.push(s.feed);
          break outer;
        }
        travelled += seg;
        pts.push([b.x, b.y, zFrom - (travelled / rampLen) * (zFrom - zTo)]);
        feeds.push(s.feed);
      }
    }
  }
  if (pts.length === 1) {
    for (const p of closeLoop(loop, zTo).slice(1)) {
      pts.push(p);
      feeds.push(s.feed);
    }
  }
  return { pts, feeds, link: 'retract' };
}

export function components(paths: PathsD): PathsD[] {
  const outers = paths.filter(p => areaD(p) > 0);
  const holes = paths.filter(p => areaD(p) < 0);
  const comps = outers.map(o => [o]);
  for (const h of holes) {
    const c = comps.find(c => pointInPolygonD(h[0]!, c[0]!) !== PointInPolygonResult.IsOutside);
    c?.push(h);
  }
  return comps;
}

/** How deep one pass cuts with this bit: a max stepdown for all bits, else the bit's own, else the material's default. */
export function stepdownFor(tool: Tool, s: Pick<CamSettings, 'maxStepdown' | 'material'>): number {
  return s.maxStepdown ?? tool.stepdown ?? defaultStepdown(s.material, tool.diameter);
}

export function depthLevels(top: number, bottom: number, maxStep: number): number[] {
  validateDepthRange(top, bottom, maxStep);
  const n = Math.max(1, Math.ceil((top - bottom) / maxStep - 1e-9));
  return Array.from({ length: n }, (_, k) => (k === n - 1 ? bottom : top - ((k + 1) * (top - bottom)) / n));
}

/** The settings a bit cuts with: its own cutting data over the job's. */
export function cuttingWith(tool: Tool, s: CamSettings): CamSettings {
  return {
    ...s,
    feed: tool.feed ?? s.feed,
    plungeFeed: tool.plungeFeed ?? s.plungeFeed,
    rampFeed: tool.rampFeed ?? s.rampFeed,
    leadFeed: tool.leadFeed ?? s.leadFeed,
    leadOutFeed: tool.leadOutFeed ?? s.leadOutFeed,
    finishFeed: tool.finishFeed ?? s.finishFeed,
    reducedFeed: tool.reducedFeed ?? s.reducedFeed,
    transitionFeed: tool.transitionFeed ?? s.transitionFeed,
    stepoverFactor: tool.stepover ? tool.stepover / tool.diameter : s.stepoverFactor,
    finalFeedFactor: tool.finalFeedFactor ?? s.finalFeedFactor,
  };
}

export function scheduledPass(
  pass: Pass,
  s: CamSettings,
  tool: Tool,
  role: MotionRole = 'cut',
  options?: { compensateArcWallFeed?: boolean }
): Pass {
  return applyFeedPolicy(
    { ...pass, phase: pass.phase ?? 'rough' },
    {
      plungeFeed: s.plungeFeed,
      rampFeed: s.rampFeed ?? s.plungeFeed,
      leadFeed: s.leadFeed ?? s.feed,
      leadOutFeed: s.leadOutFeed ?? s.leadFeed ?? s.feed,
      transitionFeed: s.transitionFeed ?? s.feed,
      reducedFeed: s.reducedFeed,
      materialSide: pass.materialSide,
      toolRadius: tool.diameter / 2,
      compensateArcWallFeed: options?.compensateArcWallFeed ?? (pass.phase === 'finish' || role === 'finish'),
      cornerFeed: s.cornerFeed ?? { factor: 0.5, minAngleDeg: 30, maxRadius: tool.diameter / 2, distance: tool.diameter / 4 },
    },
    role
  );
}

export function finishRoles(pass: Pass): Pass {
  return {
    ...pass,
    phase: 'finish',
    roles: pass.pts.map((p, i) =>
      pass.roles?.[i] === 'cut'
        ? 'finish'
        : (pass.roles?.[i] ??
          (i === 0 ? (pass.link === 'direct' ? 'link' : 'approach') : p[2] < pass.pts[i - 1]![2] - 1e-8 ? 'ramp' : 'finish'))
    ),
  };
}
