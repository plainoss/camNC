import { minOf, type Vec3 } from './geom';
import type { MotionPath, MotionRole } from './motion';

export interface TabInterval {
  start: number;
  end: number;
  leftRamp?: number;
  rightRamp?: number;
}

const isTupleInterval = (item: readonly [number, number] | TabInterval): item is readonly [number, number] => Array.isArray(item);

/** Repeat tab positions on every lap of a contour ramp, including intervals crossing the seam. */
export function repeatTabIntervals(
  intervals: readonly (readonly [number, number])[],
  perimeter: number,
  travel: number,
  margin?: number
): [number, number][];
export function repeatTabIntervals(intervals: readonly TabInterval[], perimeter: number, travel: number, margin?: number): TabInterval[];
export function repeatTabIntervals(
  intervals: readonly (readonly [number, number] | TabInterval)[],
  perimeter: number,
  travel: number,
  margin = 0
): ([number, number] | TabInterval)[] {
  if (!Number.isFinite(perimeter) || perimeter <= 0 || !Number.isFinite(travel) || travel < 0 || !Number.isFinite(margin) || margin < 0)
    throw new RangeError('Invalid contour length for tabs');
  const out: ([number, number] | TabInterval)[] = [];
  for (const item of intervals) {
    const tuple = isTupleInterval(item);
    const a = tuple ? item[0] : item.start;
    const b = tuple ? item[1] : item.end;
    const leftM = !tuple && item.leftRamp !== undefined ? Math.min(margin, Math.max(0, item.leftRamp)) : margin;
    const rightM = !tuple && item.rightRamp !== undefined ? Math.min(margin, Math.max(0, item.rightRamp)) : margin;
    for (let k = Math.floor((-b - rightM) / perimeter); k <= Math.ceil((travel - a + leftM) / perimeter); k++) {
      const start = a + k * perimeter;
      const end = b + k * perimeter;
      if (end + rightM >= 0 && start - leftM <= travel)
        out.push(
          tuple
            ? [start, end]
            : {
                start,
                end,
                ...(item.leftRamp !== undefined && { leftRamp: item.leftRamp }),
                ...(item.rightRamp !== undefined && { rightRamp: item.rightRamp }),
              }
        );
    }
  }
  return out;
}

/**
 * Raise the pass to the tab height over each interval, with vertical steps by default or smooth sloped ramps when
 * `options.rampAngleDeg < 90`.
 */
export function applyTabMotion<T extends MotionPath>(
  pass: T,
  intervals: readonly (readonly [number, number] | TabInterval)[],
  tabZ: number,
  plungeFeed: number,
  options?: { rampAngleDeg?: number }
): T & { roles: MotionRole[] } {
  const rampAngleDeg = options?.rampAngleDeg;
  if (rampAngleDeg !== undefined && rampAngleDeg < 90) return applyRampedTabMotion(pass, intervals, tabZ, plungeFeed, rampAngleDeg);
  const ranges = intervals.map((item): readonly [number, number] => (isTupleInterval(item) ? item : [item.start, item.end]));
  const inside = (s: number) => ranges.some(([a, b]) => s > a && s < b);
  const first = [...pass.pts[0]!] as Vec3;
  if (inside(1e-7)) first[2] = Math.max(first[2], tabZ);
  const pts: Vec3[] = [first],
    feeds = [pass.feeds[0]!],
    roles: MotionRole[] = [pass.roles?.[0] ?? (pass.link === 'direct' ? 'link' : 'approach')];
  let along = 0;
  const append = (p: Vec3, feed: number, role: MotionRole) => {
    const previous = pts.at(-1)!;
    pts.push(p);
    feeds.push(p[2] < previous[2] - 1e-8 ? Math.min(feed, plungeFeed) : feed);
    roles.push(role);
  };
  for (let i = 1; i < pass.pts.length; i++) {
    const a = pass.pts[i - 1]!,
      b = pass.pts[i]!,
      len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const boundaries = ranges.flatMap(([start, end]) => [start, end]);
    const cuts = [...new Set(boundaries.filter(s => s > along + 1e-8 && s <= along + len + 1e-8))].sort((x, y) => x - y);
    if (!cuts.length || Math.abs(cuts.at(-1)! - (along + len)) > 1e-8) cuts.push(along + len);
    for (const s of cuts) {
      const t = len > 1e-8 ? (s - along) / len : 1;
      const p = Math.abs(s - (along + len)) < 1e-8 ? ([...b] as Vec3) : (a.map((v, axis) => v + t * (b[axis]! - v)) as Vec3);
      const baseRole = pass.roles?.[i] ?? (b[2] < a[2] - 1e-8 ? (len > 1e-8 ? 'ramp' : 'plunge') : 'cut');
      const before = inside(s - 1e-7) ? Math.max(p[2], tabZ) : p[2];
      const after = inside(s + 1e-7) ? Math.max(p[2], tabZ) : p[2];
      append([p[0], p[1], before], pass.feeds[i]!, before > p[2] + 1e-8 ? 'tab' : baseRole);
      if (Math.abs(after - before) > 1e-8) append([p[0], p[1], after], pass.feeds[i]!, 'tab');
    }
    along += len;
  }
  return { ...pass, pts, feeds, roles };
}

function applyRampedTabMotion<T extends MotionPath>(
  pass: T,
  intervals: readonly (readonly [number, number] | TabInterval)[],
  tabZ: number,
  plungeFeed: number,
  rampAngleDeg: number
): T & { roles: MotionRole[] } {
  if (!Number.isFinite(rampAngleDeg) || rampAngleDeg <= 0) throw new RangeError('Invalid tab ramp angle');
  const slope = Math.tan((rampAngleDeg * Math.PI) / 180);
  const maxDrop = Math.max(0, tabZ - minOf(pass.pts.map(p => p[2])));
  const maxRamp = maxDrop / slope;
  const specs = intervals.map(item => {
    const tuple = isTupleInterval(item);
    const start = tuple ? item[0] : item.start;
    const end = tuple ? item[1] : item.end;
    const rawLeft = !tuple && item.leftRamp !== undefined ? Math.min(maxRamp, Math.max(0, item.leftRamp)) : maxRamp;
    const rawRight = !tuple && item.rightRamp !== undefined ? Math.min(maxRamp, Math.max(0, item.rightRamp)) : maxRamp;
    const leftLen = rawLeft > 1e-6 ? rawLeft : 0;
    const rightLen = rawRight > 1e-6 ? rawRight : 0;
    return {
      start,
      end,
      leftLen,
      rightLen,
      leftSlope: leftLen > 0 ? maxDrop / leftLen : Infinity,
      rightSlope: rightLen > 0 ? maxDrop / rightLen : Infinity,
    };
  });
  const tabLimit = (s: number, dir: -1 | 1): number => {
    let best = -Infinity;
    for (const { start, end, leftLen, rightLen, leftSlope, rightSlope } of specs) {
      if (dir === -1) {
        if (s > start && s <= end) best = Math.max(best, tabZ);
        else if (leftLen > 0 && s > start - leftLen && s <= start) best = Math.max(best, tabZ - (start - s) * leftSlope);
        else if (rightLen > 0 && s > end && s <= end + rightLen) best = Math.max(best, tabZ - (s - end) * rightSlope);
      } else {
        if (s >= start && s < end) best = Math.max(best, tabZ);
        else if (leftLen > 0 && s >= start - leftLen && s < start) best = Math.max(best, tabZ - (start - s) * leftSlope);
        else if (rightLen > 0 && s >= end && s < end + rightLen) best = Math.max(best, tabZ - (s - end) * rightSlope);
      }
    }
    return best;
  };
  const tabHeight = (s: number) => Math.max(tabLimit(s, -1), tabLimit(s, 1));
  const first = [...pass.pts[0]!] as Vec3;
  first[2] = Math.max(first[2], tabLimit(0, 1));
  const pts: Vec3[] = [first],
    feeds = [pass.feeds[0]!],
    roles: MotionRole[] = [pass.roles?.[0] ?? (pass.link === 'direct' ? 'link' : 'approach')];
  let along = 0;
  const append = (p: Vec3, feed: number, role: MotionRole) => {
    const previous = pts.at(-1)!;
    pts.push(p);
    feeds.push(p[2] < previous[2] - 1e-8 ? Math.min(feed, plungeFeed) : feed);
    roles.push(role);
  };
  for (let i = 1; i < pass.pts.length; i++) {
    const a = pass.pts[i - 1]!,
      b = pass.pts[i]!,
      len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const baseFeed = pass.feeds[i]!;
    const baseRole: MotionRole = pass.roles?.[i] ?? (b[2] < a[2] - 1e-8 ? (len > 1e-8 ? 'ramp' : 'plunge') : 'cut');
    if (len <= 1e-8) {
      const zEnd = Math.max(b[2], tabLimit(along, 1));
      append([b[0], b[1], zEnd], baseFeed, zEnd > b[2] + 1e-8 ? 'tab' : baseRole);
      along += len;
      continue;
    }
    const s0 = along,
      s1 = along + len;
    const mBase = (b[2] - a[2]) / len;
    const zBase = (s: number) => a[2] + mBase * (s - s0);
    const candidates: number[] = [];
    const addCandidate = (s: number) => {
      if (s > s0 + 1e-8 && s < s1 - 1e-8) candidates.push(s);
    };
    const addCrossing = (yRef: number, sRef: number, m2: number, lo: number, hi: number) => {
      if (Math.abs(mBase - m2) <= 1e-12 || hi <= lo + 1e-12) return;
      const sStar = (yRef - m2 * sRef - (a[2] - mBase * s0)) / (mBase - m2);
      if (sStar > lo + 1e-8 && sStar < hi - 1e-8) addCandidate(sStar);
    };
    for (const { start, end, leftLen, rightLen, leftSlope, rightSlope } of specs) {
      if (end + rightLen <= s0 + 1e-8 || start - leftLen >= s1 - 1e-8) continue;
      if (leftLen > 0) {
        addCandidate(start - leftLen);
        addCrossing(tabZ, start, leftSlope, Math.max(s0, start - leftLen), Math.min(s1, start));
      }
      addCandidate(start);
      addCrossing(tabZ, start, 0, Math.max(s0, start), Math.min(s1, end));
      addCandidate(end);
      if (rightLen > 0) {
        addCandidate(end + rightLen);
        addCrossing(tabZ, end, -rightSlope, Math.max(s0, end), Math.min(s1, end + rightLen));
      }
    }
    for (let j = 0; j < specs.length; j++) {
      const sj = specs[j]!;
      if (sj.rightLen <= 0) continue;
      for (let k = 0; k < specs.length; k++) {
        const sk = specs[k]!;
        if (sk.leftLen <= 0 || sj.end >= sk.start) continue;
        const sv = (sj.end * sj.rightSlope + sk.start * sk.leftSlope) / (sj.rightSlope + sk.leftSlope);
        if (sv > sj.end && sv < sk.start && sv > s0 + 1e-8 && sv < s1 - 1e-8) {
          const hm = tabHeight(sv);
          if (hm < tabZ - 1e-8 && hm > zBase(sv) + 1e-8) addCandidate(sv);
        }
      }
    }
    candidates.sort((x, y) => x - y);
    let prevCut = s0;
    const cuts: number[] = [];
    for (const c of candidates)
      if (c > prevCut + 1e-8) {
        cuts.push(c);
        prevCut = c;
      }
    cuts.push(s1);
    let u0 = s0;
    for (const u1 of cuts) {
      const t = (u1 - s0) / len;
      const x = u1 === s1 ? b[0] : a[0] + t * (b[0] - a[0]);
      const y = u1 === s1 ? b[1] : a[1] + t * (b[1] - a[1]);
      const zb0 = u0 === s0 ? a[2] : zBase(u0);
      const zb1 = u1 === s1 ? b[2] : zBase(u1);
      const zStart = Math.max(zb0, tabLimit(u0, 1));
      const zEndBefore = Math.max(zb1, tabLimit(u1, -1));
      const zEndAfter = Math.max(zb1, tabLimit(u1, 1));
      const um = (u0 + u1) / 2;
      const lifted = tabHeight(um) > zBase(um) + 1e-8 || zStart > zb0 + 1e-8 || zEndBefore > zb1 + 1e-8;
      append([x, y, zEndBefore], baseFeed, lifted ? 'tab' : baseRole);
      if (Math.abs(zEndAfter - zEndBefore) > 1e-8) append([x, y, zEndAfter], baseFeed, 'tab');
      u0 = u1;
    }
    along = s1;
  }
  return { ...pass, pts, feeds, roles };
}
