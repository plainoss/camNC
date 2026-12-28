import type { ModelEdge } from './edgePick';
import type { MeasureArc, MeasureVec3 } from './measureGeometry';

export interface CurvedMeasurementEdge {
  a: MeasureVec3;
  b: MeasureVec3;
  points: MeasureVec3[];
  arc: MeasureArc;
  /** Constituent count === 1 mesh boundary segments belonging to this arc or circle. */
  segments: ModelEdge[];
}
export interface PartitionedBoundaryEdges {
  arcs: CurvedMeasurementEdge[];
  straightSegments: ModelEdge[];
}

const kMaxTurnRad = (30 * Math.PI) / 180 - 1e-6,
  kMinTurnRad = 1e-4,
  kMaxChordJump = 2.5,
  kMaxChordSpreadRatio = 1.5;

const sub = (a: MeasureVec3, b: MeasureVec3): MeasureVec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: MeasureVec3, b: MeasureVec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: MeasureVec3, b: MeasureVec3): MeasureVec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const distance = (a: MeasureVec3, b: MeasureVec3) => Math.hypot(...sub(a, b));
const unit = (v: MeasureVec3): MeasureVec3 => {
  const len = Math.hypot(...v);
  return len > 0 ? [v[0] / len, v[1] / len, v[2] / len] : [0, 0, 0];
};
const compareVec3 = (a: MeasureVec3, b: MeasureVec3): number =>
  a[0] !== b[0] ? (a[0] < b[0] ? -1 : 1) : a[1] !== b[1] ? (a[1] < b[1] ? -1 : 1) : a[2] !== b[2] ? (a[2] < b[2] ? -1 : 1) : 0;

type Frame = { normalUnit: MeasureVec3; uAxis: MeasureVec3; vAxis: MeasureVec3; axis: MeasureVec3 };
type CircleFit = { center: [number, number]; radius: number; spread: number };
type ChainFit = { circle: CircleFit; totalSweep: number; avgChord: number; avgTurn: number };

function planeFrame(normal: MeasureVec3): Frame {
  const n = unit(normal),
    flip = n.find(value => Math.abs(value) > 1e-6);
  const normalUnit = (flip !== undefined && flip < 0 ? [-n[0], -n[1], -n[2]] : n).map(v => (Object.is(v, -0) ? 0 : v)) as MeasureVec3;
  const uAxis = unit(Math.abs(normalUnit[0]) < 0.9 ? cross(normalUnit, [1, 0, 0]) : cross(normalUnit, [0, 1, 0]));
  return { normalUnit, uAxis, vAxis: cross(normalUnit, uAxis), axis: normalUnit };
}

function fitCircle(points: readonly [number, number][]): CircleFit | null {
  const mx = points.reduce((s, p) => s + p[0], 0) / points.length,
    my = points.reduce((s, p) => s + p[1], 0) / points.length;
  let suu = 0,
    suv = 0,
    svv = 0,
    a = 0,
    b = 0;
  for (const [x, y] of points) {
    const u = x - mx,
      v = y - my;
    suu += u * u;
    suv += u * v;
    svv += v * v;
    a += (u * u * u + u * v * v) / 2;
    b += (v * v * v + v * u * u) / 2;
  }
  const det = suu * svv - suv * suv,
    trace = suu + svv;
  if (!(Math.abs(det) > 1e-12 * trace * trace)) return null;
  const center: [number, number] = [(a * svv - b * suv) / det + mx, (b * suu - a * suv) / det + my];
  const radii = points.map(([x, y]) => Math.hypot(x - center[0], y - center[1]));
  const radius = radii.reduce((sum, r) => sum + r, 0) / radii.length;
  return Number.isFinite(radius) && radius > 0 ? { center, radius, spread: Math.max(...radii.map(r => Math.abs(r - radius))) } : null;
}

function validateArcChain(points3d: readonly MeasureVec3[], closed: boolean, { uAxis, vAxis }: Frame): ChainFit | null {
  const segCount = closed ? points3d.length : points3d.length - 1;
  if (segCount < (closed ? 4 : 3)) return null;
  const pts2d = points3d.map(p => [dot(p, uAxis), dot(p, vAxis)] as [number, number]);
  const circle = fitCircle(pts2d);
  if (!circle || circle.spread > circle.radius * 1e-3) return null;

  const angles = pts2d.map(([x, y]) => Math.atan2(y - circle.center[1], x - circle.center[0]));
  let sign = 0,
    totalSweep = 0,
    minChord = Infinity,
    maxChord = 0,
    sumChord = 0;
  for (let i = 0; i < segCount; i++) {
    const [p, q] = [pts2d[i]!, pts2d[(i + 1) % pts2d.length]!];
    const chord = Math.hypot(q[0] - p[0], q[1] - p[1]);
    if (!(chord > 0)) return null;
    minChord = Math.min(minChord, chord);
    maxChord = Math.max(maxChord, chord);
    sumChord += chord;
    const da = angles[(i + 1) % angles.length]! - angles[i]!,
      dTheta = Math.atan2(Math.sin(da), Math.cos(da)),
      stepSign = Math.sign(dTheta),
      absStep = Math.abs(dTheta);
    if (stepSign === 0 || absStep <= 1e-6 || absStep >= Math.PI / 2) return null;
    if (sign === 0) sign = stepSign;
    else if (stepSign !== sign) return null;
    totalSweep += absStep;
  }
  if (closed ? Math.abs(totalSweep - 2 * Math.PI) > 1e-3 : !(totalSweep >= 5e-3 && totalSweep <= 2 * Math.PI + 1e-3)) return null;
  if (maxChord > minChord * kMaxChordSpreadRatio) return null;

  const turnCount = closed ? segCount : segCount - 1;
  let turnSign = 0,
    minTurn = Infinity,
    maxTurn = 0,
    sumTurn = 0;
  for (let i = 0; i < turnCount; i++) {
    const [a, b, c] = [pts2d[i]!, pts2d[(i + 1) % pts2d.length]!, pts2d[(i + 2) % pts2d.length]!];
    const [abx, aby, bcx, bcy] = [b[0] - a[0], b[1] - a[1], c[0] - b[0], c[1] - b[1]];
    const turn = Math.atan2(abx * bcy - aby * bcx, abx * bcx + aby * bcy),
      tSign = Math.sign(turn),
      absTurn = Math.abs(turn);
    if (tSign === 0 || absTurn <= kMinTurnRad || absTurn >= kMaxTurnRad) return null;
    if (turnSign === 0) turnSign = tSign;
    else if (tSign !== turnSign) return null;
    minTurn = Math.min(minTurn, absTurn);
    maxTurn = Math.max(maxTurn, absTurn);
    sumTurn += absTurn;
  }
  if (maxTurn > Math.max(1e-4, minTurn) * kMaxChordSpreadRatio) return null;
  return { circle, totalSweep, avgChord: sumChord / segCount, avgTurn: sumTurn / turnCount };
}

function buildCurvedEdge(
  points3d: MeasureVec3[],
  segments: ModelEdge[],
  closed: boolean,
  fit: ChainFit,
  frame: Frame
): CurvedMeasurementEdge {
  const { normalUnit, uAxis, vAxis, axis } = frame;
  let ordered: MeasureVec3[], b: MeasureVec3;
  if (closed) {
    let minIndex = 0;
    for (let i = 1; i < points3d.length; i++) if (compareVec3(points3d[i]!, points3d[minIndex]!) < 0) minIndex = i;
    const rotated = [...points3d.slice(minIndex), ...points3d.slice(0, minIndex)];
    ordered = compareVec3(rotated[1]!, rotated[rotated.length - 1]!) > 0 ? [rotated[0]!, ...rotated.slice(1).reverse()] : rotated;
    b = ordered.reduce(
      (best, c) => {
        const dist = distance(ordered[0]!, c),
          bestDist = distance(ordered[0]!, best);
        return dist > bestDist + 1e-9 || (Math.abs(dist - bestDist) <= 1e-9 && compareVec3(c, best) < 0) ? c : best;
      },
      ordered[Math.floor(ordered.length / 2)]!
    );
  } else {
    ordered = compareVec3(points3d[0]!, points3d[points3d.length - 1]!) > 0 ? [...points3d].reverse() : [...points3d];
    b = ordered[ordered.length - 1]!;
  }
  const canonicalFit = validateArcChain(ordered, closed, frame) ?? fit;
  const offset = ordered.reduce((sum, p) => sum + dot(p, normalUnit), 0) / ordered.length;
  const center = [0, 1, 2].map(
    i => uAxis[i]! * canonicalFit.circle.center[0] + vAxis[i]! * canonicalFit.circle.center[1] + normalUnit[i]! * offset
  ) as MeasureVec3;
  const sweep = closed ? 2 * Math.PI : canonicalFit.totalSweep;
  return {
    a: ordered[0]!,
    b,
    points: closed ? [...ordered, ordered[0]!] : ordered,
    arc: {
      center,
      axis,
      radius: canonicalFit.circle.radius,
      closed,
      length: canonicalFit.circle.radius * sweep,
      ...(closed ? {} : { sweepDeg: (sweep * 180) / Math.PI }),
    },
    segments,
  };
}

function outlierOk(trimmed: MeasureVec3, adjacent: MeasureVec3, nextArc: MeasureVec3, fit: ChainFit, { uAxis, vAxis }: Frame): boolean {
  const residual = Math.abs(
    Math.hypot(dot(trimmed, uAxis) - fit.circle.center[0], dot(trimmed, vAxis) - fit.circle.center[1]) - fit.circle.radius
  );
  if (!(residual > Math.max(fit.circle.radius * 1e-3, fit.circle.spread * 3))) return false;
  const joinTurn = Math.acos(Math.max(-1, Math.min(1, dot(unit(sub(adjacent, trimmed)), unit(sub(nextArc, adjacent))))));
  return distance(trimmed, adjacent) > 1.3 * fit.avgChord || joinTurn < 0.85 * fit.avgTurn || residual > fit.circle.radius * 5e-3;
}

function bestTrimmedArc(pts: MeasureVec3[], frame: Frame) {
  let best: { start: number; end: number; fit: ChainFit } | null = null,
    bestCost = 3;
  for (const [start, end] of [
    [1, pts.length],
    [0, pts.length - 1],
    [1, pts.length - 1],
  ] as const) {
    if (end - start < 4) continue;
    const fit = validateArcChain(pts.slice(start, end), false, frame);
    if (!fit || (start === 1 && !outlierOk(pts[0]!, pts[1]!, pts[2]!, fit, frame))) continue;
    if (end === pts.length - 1 && !outlierOk(pts[pts.length - 1]!, pts[pts.length - 2]!, pts[pts.length - 3]!, fit, frame)) continue;
    const cost = start + (pts.length - end);
    if (cost < bestCost || (cost === bestCost && (!best || fit.circle.spread < best.fit.circle.spread))) {
      best = { start, end, fit };
      bestCost = cost;
    }
  }
  return best;
}

/** Extracts coplanar circular/arc edges from count === 1 boundary segments; straight segments remain in `straightSegments`. */
export function extractCurvedMeasurementEdges(segments: readonly ModelEdge[], faceNormal: MeasureVec3): PartitionedBoundaryEdges {
  if (segments.length < 3) return { arcs: [], straightSegments: [...segments] };
  const eps = Math.max(1e-6, segments.reduce((m, s) => Math.max(m, ...s.a.map(Math.abs), ...s.b.map(Math.abs)), 1) * 1e-6);
  const buckets = new Map<string, number[]>(),
    positions: MeasureVec3[] = [],
    adj: { seg: number; other: number }[][] = [];
  const intern = (p: MeasureVec3): number => {
    const [cx, cy, cz] = p.map(value => Math.round(value / eps));
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dz = -1; dz <= 1; dz++)
          for (const idx of buckets.get(`${cx! + dx},${cy! + dy},${cz! + dz}`) ?? []) if (distance(positions[idx]!, p) < eps) return idx;
    const idx = positions.length,
      key = `${cx},${cy},${cz}`;
    positions.push(p);
    adj.push([]);
    buckets.set(key, [...(buckets.get(key) ?? []), idx]);
    return idx;
  };

  const graphSegs: { u: number; v: number; len: number; model: ModelEdge }[] = [];
  const straightSegments: ModelEdge[] = [];
  const seenEdge = new Set<string>();
  for (const model of segments) {
    const len = distance(model.a, model.b),
      u = len > eps ? intern(model.a) : -1,
      v = len > eps ? intern(model.b) : -1;
    if (!(len > eps) || u === v) {
      straightSegments.push(model);
      continue;
    }
    const pairKey = u < v ? `${u}/${v}` : `${v}/${u}`;
    if (seenEdge.has(pairKey)) continue;
    seenEdge.add(pairKey);
    const segIdx = graphSegs.length;
    graphSegs.push({ u, v, len, model });
    adj[u]!.push({ seg: segIdx, other: v });
    adj[v]!.push({ seg: segIdx, other: u });
  }

  const linkedVertex = positions.map((_, v) => {
    const inc = adj[v]!;
    if (inc.length !== 2 || inc[0]!.seg === inc[1]!.seg) return false;
    const [a, b] = inc as [(typeof inc)[0], (typeof inc)[0]];
    if (Math.max(graphSegs[a.seg]!.len, graphSegs[b.seg]!.len) > kMaxChordJump * Math.min(graphSegs[a.seg]!.len, graphSegs[b.seg]!.len))
      return false;
    const turn = Math.acos(
      Math.max(-1, Math.min(1, dot(unit(sub(positions[v]!, positions[a.other]!)), unit(sub(positions[b.other]!, positions[v]!)))))
    );
    return turn > kMinTurnRad && turn < kMaxTurnRad;
  });

  const frame = planeFrame(faceNormal);
  const visited = new Uint8Array(graphSegs.length);
  const arcs: CurvedMeasurementEdge[] = [];
  const walk = (startV: number, firstSeg: number, firstOther: number, closed: boolean) => {
    const vertIds = [startV, firstOther],
      segIds = [firstSeg];
    visited[firstSeg] = 1;
    let cur = firstOther,
      prevSeg = firstSeg;
    while (linkedVertex[cur]) {
      const next = adj[cur]!.find(entry => entry.seg !== prevSeg);
      if (!next || visited[next.seg]) break;
      visited[next.seg] = 1;
      segIds.push(next.seg);
      if (!closed || next.other !== startV) vertIds.push(next.other);
      prevSeg = next.seg;
      cur = next.other;
      if (closed && cur === startV) break;
    }
    return { vertIds, segIds, closedToStart: cur === startV };
  };

  for (let startV = 0; startV < positions.length; startV++) {
    if (linkedVertex[startV]) continue;
    for (const first of adj[startV]!) {
      if (visited[first.seg]) continue;
      const { vertIds, segIds } = walk(startV, first.seg, first.other, false);
      const pts = vertIds.map(id => positions[id]!),
        segModels = segIds.map(id => graphSegs[id]!.model);
      const closed = vertIds[0] === vertIds[vertIds.length - 1] && segIds.length >= 4;
      const closedFit = closed ? validateArcChain(pts.slice(0, -1), true, frame) : null;
      const fit = closedFit ?? validateArcChain(pts, false, frame);
      if (fit) {
        arcs.push(buildCurvedEdge(closedFit ? pts.slice(0, -1) : pts, segModels, Boolean(closedFit), fit, frame));
        continue;
      }
      const chosen = segModels.length >= 4 ? bestTrimmedArc(pts, frame) : null;
      if (chosen) {
        if (chosen.start === 1) straightSegments.push(segModels[0]!);
        if (chosen.end === pts.length - 1) straightSegments.push(segModels[segModels.length - 1]!);
        arcs.push(
          buildCurvedEdge(pts.slice(chosen.start, chosen.end), segModels.slice(chosen.start, chosen.end - 1), false, chosen.fit, frame)
        );
      } else straightSegments.push(...segModels);
    }
  }

  for (let s = 0; s < graphSegs.length; s++) {
    if (visited[s]) continue;
    const { u, v } = graphSegs[s]!;
    const { vertIds, segIds, closedToStart } = walk(u, s, v, true);
    const pts = vertIds.map(id => positions[id]!),
      segModels = segIds.map(id => graphSegs[id]!.model);
    const fit = closedToStart ? validateArcChain(pts, true, frame) : null;
    if (fit) arcs.push(buildCurvedEdge(pts, segModels, true, fit, frame));
    else straightSegments.push(...segModels);
  }
  return { arcs, straightSegments };
}
