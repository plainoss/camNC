import { normalizeAngleDeg, type Poly2D, type RotationPolicy } from './nest';

export const POLICY_ANGLES: Record<RotationPolicy, readonly number[]> = {
  none: [0],
  grain: [0, 180],
  cardinal: [0, 90, 180, 270],
  free: [0, 45, 90, 135, 180, 225, 270, 315],
};

const kMinSegmentLenMm = 1e-7;
const kMinDominantEdgeMm = 2;
const kCollinearTolDeg = 0.5;
const kMultiple45GuardDeg = 2;
const kMinPerimeterFraction = 0.1;
const kAngleClusterTolDeg = 0.1;
const kMaxDominantAngles = 2;
const kMaxFreeCandidateAngles = 16;

function signedAngleDiffDeg(a: number, b: number): number {
  let d = ((((a - b + 180) % 360) + 360) % 360) - 180;
  if (d === -180) d = 180;
  return d;
}

function angularDist360(a: number, b: number): number {
  return Math.abs(signedAngleDiffDeg(a, b));
}

function foldToQuadrant(deg: number): number {
  const f = ((deg % 90) + 90) % 90;
  return f < 1e-9 || f >= 90 - 1e-9 ? 0 : f;
}

interface MergedChain {
  len: number;
  meanDeg: number;
  minDeg: number;
  maxDeg: number;
}

function extractMergedEdges(loop: Poly2D): { chains: MergedChain[]; perimeter: number } {
  const segs: { len: number; deg: number }[] = [];
  let perimeter = 0;
  const n = loop.length;
  for (let i = 0; i < n; i++) {
    const a = loop[i]!;
    const b = loop[(i + 1) % n]!;
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    if (len <= kMinSegmentLenMm) continue;
    perimeter += len;
    segs.push({ len, deg: (Math.atan2(dy, dx) * 180) / Math.PI });
  }
  if (!segs.length) return { chains: [], perimeter: 0 };

  const chains: MergedChain[] = [];
  let curBase = segs[0]!.deg;
  let curLen = segs[0]!.len;
  let curWeighted = segs[0]!.len * curBase;
  let curMin = curBase;
  let curMax = curBase;

  for (let i = 1; i < segs.length; i++) {
    const s = segs[i]!;
    const unwrapped = curBase + signedAngleDiffDeg(s.deg, curBase);
    const nextMin = Math.min(curMin, unwrapped);
    const nextMax = Math.max(curMax, unwrapped);
    if (Math.abs(unwrapped - curBase) <= kCollinearTolDeg && nextMax - nextMin <= kCollinearTolDeg) {
      curLen += s.len;
      curWeighted += s.len * unwrapped;
      curMin = nextMin;
      curMax = nextMax;
    } else {
      chains.push({ len: curLen, meanDeg: curWeighted / curLen, minDeg: curMin, maxDeg: curMax });
      curBase = s.deg;
      curLen = s.len;
      curWeighted = s.len * curBase;
      curMin = curBase;
      curMax = curBase;
    }
  }
  chains.push({ len: curLen, meanDeg: curWeighted / curLen, minDeg: curMin, maxDeg: curMax });

  if (chains.length > 1) {
    const first = chains[0]!;
    const last = chains[chains.length - 1]!;
    const shift = last.meanDeg + signedAngleDiffDeg(first.meanDeg, last.meanDeg) - first.meanDeg;
    const minAll = Math.min(last.minDeg, first.minDeg + shift);
    const maxAll = Math.max(last.maxDeg, first.maxDeg + shift);
    if (Math.abs(signedAngleDiffDeg(first.meanDeg, last.meanDeg)) <= kCollinearTolDeg && maxAll - minAll <= kCollinearTolDeg) {
      const totalLen = last.len + first.len;
      chains[0] = {
        len: totalLen,
        meanDeg: (last.len * last.meanDeg + first.len * (first.meanDeg + shift)) / totalLen,
        minDeg: minAll,
        maxDeg: maxAll,
      };
      chains.pop();
    }
  }

  return { chains, perimeter };
}

/**
 * Append up to 2 dominant non-45° straight-edge alignment sets (<= 16 total angles) after
 * `POLICY_ANGLES.free`, preserving axis-aligned / 45° tie-break order first.
 */
export function freeCandidateAngles(outlines: readonly Poly2D[]): number[] {
  const out = [...POLICY_ANGLES.free];
  if (!outlines.length) return out;

  let outerPerimeter = 0;
  const buckets: { len: number; weightedDeg: number; meanDeg: number }[] = [];

  for (const loop of outlines) {
    if (loop.length < 2) continue;
    const { chains, perimeter } = extractMergedEdges(loop);
    outerPerimeter += perimeter;
    for (const c of chains) {
      if (c.len < kMinDominantEdgeMm) continue;
      const folded = foldToQuadrant(c.meanDeg);
      const dist45 = Math.min(folded, Math.abs(folded - 45), 90 - folded);
      if (dist45 <= kMultiple45GuardDeg) continue;

      let matched = false;
      for (const b of buckets) {
        if (Math.abs(b.meanDeg - folded) <= kAngleClusterTolDeg) {
          b.len += c.len;
          b.weightedDeg += c.len * folded;
          b.meanDeg = b.weightedDeg / b.len;
          matched = true;
          break;
        }
      }
      if (!matched) buckets.push({ len: c.len, weightedDeg: c.len * folded, meanDeg: folded });
    }
  }

  if (outerPerimeter <= 1e-6) return out;

  const minLen = outerPerimeter * kMinPerimeterFraction;
  const dominant = buckets
    .filter(b => b.len >= minLen)
    .sort((a, b) => b.len - a.len || a.meanDeg - b.meanDeg)
    .slice(0, kMaxDominantAngles);

  for (const d of dominant) {
    const theta = d.meanDeg;
    for (const step of [0, 90, 180, 270]) {
      if (out.length >= kMaxFreeCandidateAngles) return out;
      const cand = normalizeAngleDeg(-theta + step);
      if (!out.some(existing => angularDist360(existing, cand) < kAngleClusterTolDeg)) {
        out.push(cand);
      }
    }
  }
  return out;
}
