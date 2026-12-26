import type { Vec3 } from './geom';

export const MOTION_ROLES = ['approach', 'plunge', 'ramp', 'lead-in', 'cut', 'corner', 'finish', 'lead-out', 'link', 'tab'] as const;
export type MotionRole = (typeof MOTION_ROLES)[number];

export interface CornerFeedSettings {
  factor: number;
  minAngleDeg: number;
  /** Small-radius curves also qualify when their accumulated turn exceeds minAngleDeg. */
  maxRadius: number;
  /** Length before and after a qualifying turn to reduce, measured along the programmed path. */
  distance: number;
}

export interface MotionPath {
  pts: Vec3[];
  feeds: number[];
  /** Role of the move ending at each point; index zero describes the approach or link. */
  roles?: MotionRole[];
  link?: 'direct' | 'retract';
}

export interface FeedPolicy {
  plungeFeed: number;
  rampFeed: number;
  leadFeed: number;
  leadOutFeed?: number;
  transitionFeed?: number;
  reducedFeed?: number;
  materialSide?: 'left' | 'right';
  cornerFeed?: CornerFeedSettings | false;
  toolRadius?: number;
  compensateArcWallFeed?: boolean;
}

const cutting = (role: MotionRole) => role === 'cut' || role === 'finish';
const xy = (a: Vec3, b: Vec3) => Math.hypot(b[0] - a[0], b[1] - a[1]);

/** Remove redundant straight cutting vertices without crossing a feed or semantic boundary. */
function compactCuttingMoves<T extends MotionPath & { roles: MotionRole[] }>(pass: T): T {
  const pts: Vec3[] = [],
    feeds: number[] = [],
    roles: MotionRole[] = [];
  for (let i = 0; i < pass.pts.length; i++) {
    pts.push(pass.pts[i]!);
    feeds.push(pass.feeds[i]!);
    roles.push(pass.roles[i]!);
    while (pts.length >= 3) {
      const last = pts.length - 1;
      if (feeds[last - 1] !== feeds[last] || roles[last - 1] !== roles[last]) break;
      const lastRole = roles[last]!;
      if (!cutting(lastRole) && lastRole !== 'corner') break;
      const a = pts[last - 2]!,
        b = pts[last - 1]!,
        c = pts[last]!;
      const direction = c.map((value, axis) => value - a[axis]!);
      const length2 = direction.reduce((sum, value) => sum + value * value, 0);
      if (length2 < 1e-18) break;
      const t = direction.reduce((sum, value, axis) => sum + (b[axis]! - a[axis]!) * value, 0) / length2;
      if (t < 0 || t > 1 || Math.hypot(...b.map((value, axis) => value - a[axis]! - t * direction[axis]!)) > 1e-9) break;
      pts.splice(last - 1, 1);
      feeds.splice(last - 1, 1);
      roles.splice(last - 1, 1);
    }
  }
  return { ...pass, pts, feeds, roles };
}

/** Feed scheduling changes only segment endpoints along existing lines, never the path's geometry. */
export function applyFeedPolicy<T extends MotionPath>(
  pass: T,
  policy: FeedPolicy,
  defaultRole: MotionRole = 'cut'
): T & { roles: MotionRole[] } {
  const roles = pass.pts.map((p, i): MotionRole => {
    const existing = pass.roles?.[i];
    if (existing) return existing;
    if (!i) return pass.link === 'direct' ? 'link' : 'approach';
    const a = pass.pts[i - 1]!;
    if (p[2] < a[2] - 1e-8) return xy(a, p) > 1e-8 ? 'ramp' : 'plunge';
    return defaultRole;
  });
  const feeds = pass.feeds.map((feed, i) => {
    const role = roles[i]!;
    if (role === 'ramp') return policy.rampFeed;
    if (role === 'plunge' || role === 'approach') return policy.plungeFeed;
    if (role === 'lead-in') return policy.leadFeed;
    if (role === 'lead-out') return policy.leadOutFeed ?? policy.leadFeed;
    if (role === 'link') return policy.transitionFeed ?? feed;
    return feed;
  });
  const result = { ...pass, pts: [...pass.pts], feeds, roles };
  const settings = policy.cornerFeed;
  if (!settings || !policy.materialSide || pass.pts.length < 3) return compactCuttingMoves(result);

  const pts = pass.pts;
  const cumulative = [0];
  for (let i = 1; i < pts.length; i++) cumulative.push(cumulative[i - 1]! + xy(pts[i - 1]!, pts[i]!));
  const total = cumulative.at(-1)!;
  if (total < 1e-8) return compactCuttingMoves(result);
  const firstPt = pts[0]!,
    lastPt = pts.at(-1)!;
  const closed = xy(firstPt, lastPt) < 1e-7 && Math.abs(firstPt[2] - lastPt[2]) < 1e-7;
  const sign = policy.materialSide === 'right' ? 1 : -1;
  const turns: { at: number; angle: number; radius: number }[] = [];
  for (let i = closed ? 0 : 1; i < pts.length - 1; i++) {
    const a = pts[i ? i - 1 : pts.length - 2]!,
      b = pts[i]!,
      c = pts[i + 1]!;
    if (!cutting(roles[i || pts.length - 1]!) || !cutting(roles[i + 1]!)) continue;
    if (Math.abs(a[2] - b[2]) > 1e-7 || Math.abs(c[2] - b[2]) > 1e-7) continue;
    const ux = b[0] - a[0],
      uy = b[1] - a[1],
      vx = c[0] - b[0],
      vy = c[1] - b[1];
    const l1 = Math.hypot(ux, uy),
      l2 = Math.hypot(vx, vy);
    if (l1 < 1e-8 || l2 < 1e-8) continue;
    const cross = ux * vy - uy * vx;
    const dot = ux * vx + uy * vy;
    // Skip exact 180° collinear backtrack reversals (e.g. rampAlong return) so signed atan2 doesn't act asymmetrically.
    if (Math.abs(cross) <= 1e-9 * l1 * l2 && dot < 0) continue;
    const angle = sign * Math.atan2(cross, dot);
    if (Math.abs(angle) <= 1e-7) continue;
    // Walk past collinear cutting vertices (e.g. rampLoop seam split `bottom` on a chord) so unequal chord splits don't distort the 3-point circumradius.
    let ia = i ? i - 1 : pts.length - 2;
    for (let steps = 0; steps < pts.length - 2; steps++) {
      const prevIdx = ia ? ia - 1 : closed ? pts.length - 2 : -1;
      if (prevIdx < 0 || prevIdx === i) break;
      const pPrev = pts[prevIdx]!,
        pCur = pts[ia]!;
      if (!cutting(roles[ia || pts.length - 1]!) || Math.abs(pPrev[2] - b[2]) > 1e-7) break;
      const dx1 = pCur[0] - pPrev[0],
        dy1 = pCur[1] - pPrev[1],
        dl1 = Math.hypot(dx1, dy1);
      if (dl1 < 1e-8) {
        ia = prevIdx;
        continue;
      }
      const dx2 = b[0] - pCur[0],
        dy2 = b[1] - pCur[1],
        dl2 = Math.hypot(dx2, dy2);
      if (Math.abs(dx1 * dy2 - dy1 * dx2) <= 1e-9 * dl1 * dl2 && dx1 * dx2 + dy1 * dy2 > 0) ia = prevIdx;
      else break;
    }
    let ic = i + 1;
    for (let steps = 0; steps < pts.length - 2; steps++) {
      const nextIdx = ic + 1 < pts.length ? ic + 1 : closed ? 1 : -1;
      if (nextIdx < 0 || nextIdx === i) break;
      const pCur = pts[ic]!,
        pNext = pts[nextIdx]!;
      if (!cutting(roles[nextIdx]!) || Math.abs(pNext[2] - b[2]) > 1e-7) break;
      const dx1 = pCur[0] - b[0],
        dy1 = pCur[1] - b[1],
        dl1 = Math.hypot(dx1, dy1);
      const dx2 = pNext[0] - pCur[0],
        dy2 = pNext[1] - pCur[1],
        dl2 = Math.hypot(dx2, dy2);
      if (dl2 < 1e-8) {
        ic = nextIdx;
        continue;
      }
      if (Math.abs(dx1 * dy2 - dy1 * dx2) <= 1e-9 * dl1 * dl2 && dx1 * dx2 + dy1 * dy2 > 0) ic = nextIdx;
      else break;
    }
    const ra = pts[ia]!,
      rc = pts[ic]!;
    const rux = b[0] - ra[0],
      ruy = b[1] - ra[1],
      rvx = rc[0] - b[0],
      rvy = rc[1] - b[1];
    const rl1 = Math.hypot(rux, ruy),
      rl2 = Math.hypot(rvx, rvy);
    const rCross = rux * rvy - ruy * rvx;
    const radius = Math.abs(rCross) > 1e-12 ? (rl1 * rl2 * xy(ra, rc)) / (2 * Math.abs(rCross)) : Infinity;
    turns.push({ at: cumulative[i]!, angle, radius });
  }
  const threshold = (settings.minAngleDeg * Math.PI) / 180;
  interface CornerInterval {
    start: number;
    end: number;
    minRadius: number;
  }
  const intervals: CornerInterval[] = [];
  for (const turn of turns) {
    if (turn.angle <= 0) continue;
    const accumulated = turns.reduce((sum, other) => {
      const d = Math.abs(turn.at - other.at);
      return sum + ((closed ? Math.min(d, total - d) : d) <= settings.distance ? other.angle : 0);
    }, 0);
    const isCurved = turn.radius <= settings.maxRadius && turn.radius > 1e-4 && accumulated >= threshold;
    if (turn.angle < threshold && !isCurved) continue;
    const minRadius = isCurved ? turn.radius : Infinity;
    intervals.push({ start: Math.max(0, turn.at - settings.distance), end: Math.min(total, turn.at + settings.distance), minRadius });
    if (closed && turn.at < settings.distance) intervals.push({ start: total + turn.at - settings.distance, end: total, minRadius });
    if (closed && total - turn.at < settings.distance) intervals.push({ start: 0, end: turn.at + settings.distance - total, minRadius });
  }
  if (!intervals.length) return compactCuttingMoves(result);
  // Adjacent chords of one curved corner create overlapping zones. Only the union's
  // outer boundaries can change the feed; internal boundaries add no information.
  const merged: CornerInterval[] = [];
  for (const interval of intervals.sort((a, b) => a.start - b.start)) {
    const previous = merged.at(-1);
    if (previous && interval.start <= previous.end + 1e-8) {
      previous.end = Math.max(previous.end, interval.end);
      previous.minRadius = Math.min(previous.minRadius, interval.minRadius);
    } else merged.push({ ...interval });
  }
  if (closed && merged.length > 1 && merged[0]!.start <= 1e-8 && merged.at(-1)!.end >= total - 1e-8) {
    const seamRadius = Math.min(merged[0]!.minRadius, merged.at(-1)!.minRadius);
    merged[0]!.minRadius = seamRadius;
    merged.at(-1)!.minRadius = seamRadius;
  }
  const compensate = Boolean(policy.compensateArcWallFeed && policy.toolRadius && policy.reducedFeed === undefined);
  const feedFor = (interval: CornerInterval, feed: number): number => {
    if (compensate && Number.isFinite(interval.minRadius) && feed > 0) {
      const minFloor = Math.min(settings.factor, policy.plungeFeed / feed);
      const rcFactor = interval.minRadius / (interval.minRadius + policy.toolRadius!);
      const effFactor = Math.min(settings.factor, Math.max(minFloor, rcFactor));
      return Math.min(feed, feed * effFactor);
    }
    return Math.min(feed, policy.reducedFeed ?? feed * settings.factor);
  };
  const outPts: Vec3[] = [pts[0]!];
  const outFeeds = [feeds[0]!],
    outRoles = [roles[0]!];
  for (let i = 1; i < pts.length; i++) {
    const start = cumulative[i - 1]!,
      end = cumulative[i]!,
      len = end - start;
    const feed = feeds[i]!,
      role = roles[i]!,
      prevPt = pts[i - 1]!,
      curPt = pts[i]!;
    if (len < 1e-9 || !cutting(role)) {
      outPts.push(curPt);
      outFeeds.push(feed);
      outRoles.push(role);
      continue;
    }
    // Feeds are posted to 0.001 mm/min; equal output values need no geometric or role boundary.
    const active = merged.filter(interval => feedFor(interval, feed).toFixed(3) !== feed.toFixed(3));
    if (!active.length) {
      outPts.push(curPt);
      outFeeds.push(feed);
      outRoles.push(role);
      continue;
    }
    const limits = [...new Set(active.flatMap(interval => [interval.start, interval.end]))].sort((a, b) => a - b);
    const cuts = [...limits.filter(s => s > start + 1e-8 && s < end - 1e-8), end];
    let previous = start;
    for (const at of cuts) {
      const t = (at - start) / len;
      const p: Vec3 = at === end ? [...curPt] : (prevPt.map((v, axis) => v + t * (curPt[axis]! - v)) as Vec3);
      const middle = (previous + at) / 2;
      const hit = active.find(interval => middle >= interval.start && middle <= interval.end);
      outPts.push(p);
      outFeeds.push(hit ? feedFor(hit, feed) : feed);
      outRoles.push(hit ? 'corner' : role);
      previous = at;
    }
  }
  return compactCuttingMoves({ ...pass, pts: outPts, feeds: outFeeds, roles: outRoles });
}
