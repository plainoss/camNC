import { consumedTools } from './consumedTools';
import { physicalJoinedCopies } from './physicalJoinedCopies';
import { isCadBody } from './extrudeSteps';
import { activeDesign } from './suppression';
import { evaluatedPartCopy } from './copies';
import { cadDrawnOnSupports, effectivePlacement } from './drawnOn';
import { cadCopyName } from './partPatterns';
import { rotateVector } from './placement';
import type { CadDocument, CadPlacement, CadPoint, EvaluatedCadPart } from './types';

type Vec3 = [number, number, number];
type Run = [number, number];

export interface CadAssemblyReport {
  /** Each placed part's box in the assembly, in mm: X left to right, Y front to back, Z up. */
  parts: { name: string; at: number[]; size: number[] }[];
  /** Material of two parts in the same place, with the box it fills and its volume in mm³. */
  collisions: { parts: [string, string]; partIds: [string, string]; at: number[]; size: number[]; volume: number }[];
}

const round = (value: number) => Math.round(value * 1000) / 1000;
/** Overlaps smaller than this, in mm³, are rounding: faces that touch. */
const kMinVolume = 1;
const kMaxCells = 400_000;
/** Cross-section cells beyond this are sampled evenly instead of at every feature edge. */
const kMaxSweepCells = 20_000;
/** Feature edges closer than this, mm, merge once an axis has too many (e.g. tessellated relief arcs). */
const kEdgeMerge = 0.25;
/** Keep every exact feature edge on an axis up to this count before merging close arc facets. */
const kExactEdgeLimit = 80;

interface LoopBox {
  loop: CadPoint[];
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

interface PreparedCut {
  outline: LoopBox;
  islands: LoopBox[];
  through: boolean;
  zLo: number;
  zHi: number;
}

interface Placed {
  id: string;
  name: string;
  part: EvaluatedCadPart;
  placement: CadPlacement;
  outline: LoopBox;
  holes: LoopBox[];
  cuts: PreparedCut[];
  /** Columns of the inverse rotation matrix so local = invX*dx + invY*dy + invZ*dz without allocations. */
  invX: Vec3;
  invY: Vec3;
  invZ: Vec3;
  pos: Vec3;
  lo: Vec3;
  hi: Vec3;
  /** Which local axis (0, 1, 2) each assembly axis aligns with, or -1 if tilted. */
  alongK: [number, number, number];
  alongSign: [number, number, number];
  /** Which assembly axis aligns with the part's thickness (local z), or -1 if tilted. */
  thicknessAxis: -1 | 0 | 1 | 2;
  axisAligned: boolean;
  /** Coordinates along each assembly axis where its material can change, for axes that are one of the part's own. */
  breaks: (number[] | null)[];
  /** Axes along which material also changes between those coordinates, across a slanted edge or a tilted part. */
  slanted: boolean[];
}

const conjugate = ([x, y, z, w]: readonly number[]) => [-x!, -y!, -z!, w!];

const toWorld = (placement: CadPlacement, point: Vec3): Vec3 => {
  const turned = rotateVector(placement.rotation, point);
  return [turned[0] + placement.position[0], turned[1] + placement.position[1], turned[2] + placement.position[2]];
};

function makeLoopBox(loop: CadPoint[]): LoopBox {
  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity;
  for (let i = 0; i < loop.length; i++) {
    const p = loop[i]!;
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  return { loop, minX, maxX, minY, maxY };
}

function pointInLoop(x: number, y: number, lb: LoopBox): boolean {
  if (x < lb.minX || x > lb.maxX || y < lb.minY || y > lb.maxY) return false;
  const polygon = lb.loop;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i]!,
      b = polygon[j]!;
    if (a.y > y !== b.y > y && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

/** Whether a point in the part's own frame (sketch x and y, z up from its underside) is material. */
function inMaterialFast(p: Placed, x: number, y: number, z: number): boolean {
  if (z < 0 || z > p.part.thickness) return false;
  if (!pointInLoop(x, y, p.outline)) return false;
  for (let i = 0; i < p.holes.length; i++) if (pointInLoop(x, y, p.holes[i]!)) return false;
  for (let i = 0; i < p.cuts.length; i++) {
    const cut = p.cuts[i]!;
    if (!cut.through && (z < cut.zLo || z > cut.zHi)) continue;
    if (!pointInLoop(x, y, cut.outline)) continue;
    let inIsland = false;
    for (let j = 0; j < cut.islands.length; j++) {
      if (pointInLoop(x, y, cut.islands[j]!)) {
        inIsland = true;
        break;
      }
    }
    if (!inIsland) return false;
  }
  return true;
}

/** Subtract sorted disjoint intervals `sub` from sorted disjoint intervals `base`. */
function subtractRuns(base: Run[], sub: Run[]): Run[] {
  if (!base.length || !sub.length) return base;
  const out: Run[] = [];
  let j = 0;
  for (let i = 0; i < base.length; i++) {
    let lo = base[i]![0];
    const hi = base[i]![1];
    while (j < sub.length && sub[j]![1] <= lo + 1e-9) j++;
    let k = j;
    while (k < sub.length && sub[k]![0] < hi - 1e-9) {
      const sLo = sub[k]![0],
        sHi = sub[k]![1];
      if (sLo > lo + 1e-9) out.push([lo, sLo]);
      if (sHi > lo) lo = sHi;
      if (lo >= hi - 1e-9) break;
      k++;
    }
    if (lo < hi - 1e-9) out.push([lo, hi]);
  }
  return out;
}

/** Exact 1D intervals along local axis `k` (0=x, 1=y) where `lb` contains points at fixed `other = c`. */
function scanlineLoop(lb: LoopBox, k: 0 | 1, c: number): Run[] {
  if (k === 0 ? c < lb.minY || c > lb.maxY : c < lb.minX || c > lb.maxX) return [];
  const poly = lb.loop;
  const xs: number[] = [];
  if (k === 0) {
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const a = poly[i]!,
        b = poly[j]!;
      if (a.y > c !== b.y > c) xs.push(a.x + ((c - a.y) * (b.x - a.x)) / (b.y - a.y));
    }
  } else {
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const a = poly[i]!,
        b = poly[j]!;
      if (a.x > c !== b.x > c) xs.push(a.y + ((c - a.x) * (b.y - a.y)) / (b.x - a.x));
    }
  }
  if (xs.length < 2) return [];
  if (xs.length === 2) {
    const a = xs[0]!,
      b = xs[1]!;
    return Math.abs(b - a) < 1e-9 ? [] : a < b ? [[a, b]] : [[b, a]];
  }
  xs.sort((a, b) => a - b);
  const runs: Run[] = [];
  for (let i = 0; i + 1 < xs.length; i += 2) {
    const a = xs[i]!,
      b = xs[i + 1]!;
    if (b - a < 1e-9) continue;
    const last = runs[runs.length - 1];
    if (last && a - last[1] < 1e-9) last[1] = b;
    else runs.push([a, b]);
  }
  return runs;
}

/** Exact local z-intervals in `[0, thickness]` where `(lx, ly, z)` is material. */
function materialZRuns(p: Placed, lx: number, ly: number): Run[] {
  if (!pointInLoop(lx, ly, p.outline)) return [];
  for (let i = 0; i < p.holes.length; i++) if (pointInLoop(lx, ly, p.holes[i]!)) return [];
  let runs: Run[] = [[0, p.part.thickness]];
  for (let i = 0; i < p.cuts.length; i++) {
    const cut = p.cuts[i]!;
    if (!pointInLoop(lx, ly, cut.outline)) continue;
    let inIsland = false;
    for (let j = 0; j < cut.islands.length; j++) {
      if (pointInLoop(lx, ly, cut.islands[j]!)) {
        inIsland = true;
        break;
      }
    }
    if (inIsland) continue;
    if (cut.through) return [];
    runs = subtractRuns(runs, [[cut.zLo, cut.zHi]]);
    if (!runs.length) return [];
  }
  return runs;
}

function mapLocalRunsToWorld(runs: Run[], origin: number, sign: number): Run[] {
  if (!runs.length) return runs;
  const out: Run[] = new Array(runs.length);
  if (sign > 0) {
    for (let i = 0; i < runs.length; i++) out[i] = [origin + runs[i]![0], origin + runs[i]![1]];
  } else {
    for (let i = 0; i < runs.length; i++) {
      const r = runs[runs.length - 1 - i]!;
      out[i] = [origin - r[1], origin - r[0]];
    }
  }
  return out;
}

function clipRuns(runs: Run[], lo: number, hi: number): Run[] {
  if (!runs.length) return runs;
  const out: Run[] = [];
  for (let i = 0; i < runs.length; i++) {
    const a = Math.max(lo, runs[i]![0]);
    const b = Math.min(hi, runs[i]![1]);
    if (b - a > 1e-9) out.push([a, b]);
  }
  return out;
}

function place(part: EvaluatedCadPart, id: string, name: string, placement: CadPlacement): Placed {
  const t = part.thickness;
  const outline = makeLoopBox(part.outline);
  const holes = part.holes.map(makeLoopBox);
  const cuts: PreparedCut[] = (part.cuts ?? []).map(cut => ({
    outline: makeLoopBox(cut.outline),
    islands: cut.islands.map(makeLoopBox),
    through: cut.through,
    zLo: cut.side === 'underside' ? cut.from : t - cut.to,
    zHi: cut.side === 'underside' ? cut.to : t - cut.from,
  }));
  const loops = [part.outline, ...part.holes, ...(part.cuts ?? []).flatMap(cut => [cut.outline, ...cut.islands])];
  const own = [
    loops.flatMap(loop => loop.map(p => p.x)),
    loops.flatMap(loop => loop.map(p => p.y)),
    [0, t, ...cuts.flatMap(cut => [cut.zLo, cut.zHi])],
  ];
  const box = [
    [outline.minX, outline.maxX],
    [outline.minY, outline.maxY],
    [0, t],
  ];
  const corners = [0, 1, 2, 3, 4, 5, 6, 7].map(i => toWorld(placement, [box[0]![i & 1]!, box[1]![(i >> 1) & 1]!, box[2]![i >> 2]!]));
  const lo = [0, 1, 2].map(a => Math.min(...corners.map(c => c[a]!))) as Vec3,
    hi = [0, 1, 2].map(a => Math.max(...corners.map(c => c[a]!))) as Vec3;
  // An assembly axis that is one of the part's own has its feature edges where material can change.
  const conj = conjugate(placement.rotation);
  const invCols: [Vec3, Vec3, Vec3] = [rotateVector(conj, [1, 0, 0]), rotateVector(conj, [0, 1, 0]), rotateVector(conj, [0, 0, 1])];
  const along = invCols.map(back => {
    const k = back.findIndex(c => Math.abs(Math.abs(c) - 1) < 1e-9);
    return { back, k, sign: k >= 0 ? Math.sign(back[k]!) : 0 };
  });
  const alongK: [number, number, number] = [along[0]!.k, along[1]!.k, along[2]!.k];
  const alongSign: [number, number, number] = [along[0]!.sign, along[1]!.sign, along[2]!.sign];
  const thicknessAxis = alongK.indexOf(2) as -1 | 0 | 1 | 2;
  const axisAligned = alongK[0] >= 0 && alongK[1] >= 0 && alongK[2] >= 0;
  const breaks = along.map(({ back, k }, a) => (k < 0 ? null : own[k]!.map(value => placement.position[a]! + back[k]! * value)));
  // A slanted edge, or a curve's facets, changes material between vertices across the sketch, but never up the
  // thickness, so the depths still break exactly while the sketch's axes are also sampled evenly.
  const square = loops.every(loop =>
    loop.every((p, i) => {
      const q = loop[(i + 1) % loop.length]!;
      return Math.abs(p.x - q.x) < 1e-9 || Math.abs(p.y - q.y) < 1e-9;
    })
  );
  return {
    id,
    name,
    part,
    placement,
    outline,
    holes,
    cuts,
    invX: invCols[0],
    invY: invCols[1],
    invZ: invCols[2],
    pos: [placement.position[0], placement.position[1], placement.position[2]],
    lo,
    hi,
    alongK,
    alongSign,
    thicknessAxis,
    axisAligned,
    breaks,
    slanted: along.map(({ k }) => k < 0 || (!square && k < 2)),
  };
}

/** Where cell edges fall along one axis of the overlap: at the parts' feature edges, or evenly. */
function cellEdges(lo: number, hi: number, breaks: readonly number[], even: number): number[] {
  const inside = [
    ...breaks.filter(value => value > lo && value < hi),
    ...Array.from({ length: Math.max(0, even - 1) }, (_, i) => lo + ((i + 1) * (hi - lo)) / even),
  ];
  const sorted = [lo, ...inside, hi].sort((a, b) => a - b);
  return sorted.filter((value, i) => i === 0 || value - sorted[i - 1]! > 1e-6);
}

/** Feature edges between `lo` and `hi`: exact when few, greedily merged when curved facets proliferate, or even if too many. */
function axisEdges(lo: number, hi: number, breaks: readonly number[], slanted: boolean, maxBreaks = 160): number[] {
  const inside = breaks.filter(value => value > lo + 1e-6 && value < hi - 1e-6).sort((a, b) => a - b);
  const unique: number[] = [];
  for (let i = 0; i < inside.length; i++) {
    const v = inside[i]!;
    if (!unique.length || v - unique[unique.length - 1]! > 1e-6) unique.push(v);
  }
  let kept = unique;
  if (unique.length > kExactEdgeLimit) {
    kept = [];
    for (let i = 0; i < unique.length; i++) {
      const v = unique[i]!;
      if (!kept.length || v - kept[kept.length - 1]! >= kEdgeMerge) kept.push(v);
    }
  }
  return kept.length > maxBreaks ? cellEdges(lo, hi, [], maxBreaks) : cellEdges(lo, hi, kept, slanted ? 24 : 0);
}

function collideAxisAligned(a: Placed, b: Placed, lo: Vec3, hi: Vec3): CadAssemblyReport['collisions'][number] | null {
  // Integrate analytically along `w = a.thicknessAxis`: for parallel boards both parts use pure 2D z-runs;
  // for perpendicular boards `u = b.thicknessAxis` has only a handful of depth breaks, keeping the 2D grid tiny.
  const w = a.thicknessAxis as 0 | 1 | 2;
  const u = (b.thicknessAxis !== w ? b.thicknessAxis : w === 0 ? 1 : 0) as 0 | 1 | 2;
  const v = (3 - u - w) as 0 | 1 | 2;
  let eu = axisEdges(lo[u], hi[u], [...(a.breaks[u] ?? []), ...(b.breaks[u] ?? [])], a.slanted[u]! || b.slanted[u]!);
  let ev = axisEdges(lo[v], hi[v], [...(a.breaks[v] ?? []), ...(b.breaks[v] ?? [])], a.slanted[v]! || b.slanted[v]!);
  if ((eu.length - 1) * (ev.length - 1) > kMaxSweepCells) {
    if (eu.length > 101) eu = cellEdges(lo[u], hi[u], [], 100);
    if (ev.length > 101) ev = cellEdges(lo[v], hi[v], [], 100);
  }
  let volume = 0;
  const min: Vec3 = [Infinity, Infinity, Infinity],
    max: Vec3 = [-Infinity, -Infinity, -Infinity];
  const at: Vec3 = [0, 0, 0];
  at[w] = (lo[w] + hi[w]) / 2;
  for (let i = 0; i < eu.length - 1; i++) {
    const u0 = eu[i]!,
      u1 = eu[i + 1]!;
    at[u] = (u0 + u1) / 2;
    const du = u1 - u0;
    for (let j = 0; j < ev.length - 1; j++) {
      const v0 = ev[j]!,
        v1 = ev[j + 1]!;
      at[v] = (v0 + v1) / 2;
      const runsA = clipRuns(materialRuns(a, w, at), lo[w], hi[w]);
      if (!runsA.length) continue;
      const runsB = clipRuns(materialRuns(b, w, at), lo[w], hi[w]);
      if (!runsB.length) continue;
      const area = du * (v1 - v0);
      let ia = 0,
        ib = 0;
      while (ia < runsA.length && ib < runsB.length) {
        const ra = runsA[ia]!,
          rb = runsB[ib]!;
        const oLo = Math.max(ra[0], rb[0]);
        const oHi = Math.min(ra[1], rb[1]);
        if (oHi - oLo > 1e-9) {
          volume += area * (oHi - oLo);
          if (u0 < min[u]) min[u] = u0;
          if (u1 > max[u]) max[u] = u1;
          if (v0 < min[v]) min[v] = v0;
          if (v1 > max[v]) max[v] = v1;
          if (oLo < min[w]) min[w] = oLo;
          if (oHi > max[w]) max[w] = oHi;
        }
        if (ra[1] < rb[1]) ia++;
        else ib++;
      }
    }
  }
  if (volume < kMinVolume) return null;
  return {
    parts: [a.name, b.name],
    partIds: [a.id, b.id],
    at: min.map(round),
    size: max.map((value, n) => round(value - min[n]!)),
    volume: round(volume),
  };
}

function collide(a: Placed, b: Placed): CadAssemblyReport['collisions'][number] | null {
  const lo: Vec3 = [Math.max(a.lo[0], b.lo[0]), Math.max(a.lo[1], b.lo[1]), Math.max(a.lo[2], b.lo[2])];
  const hi: Vec3 = [Math.min(a.hi[0], b.hi[0]), Math.min(a.hi[1], b.hi[1]), Math.min(a.hi[2], b.hi[2])];
  if (hi[0] - lo[0] < 1e-6 || hi[1] - lo[1] < 1e-6 || hi[2] - lo[2] < 1e-6) return null;
  if (a.axisAligned && b.axisAligned) return collideAxisAligned(a, b, lo, hi);
  // Tilted fallback: if one part has an axis-aligned thickness, hoist its 2D check out of that axis.
  if (a.thicknessAxis < 0 && b.thicknessAxis >= 0) {
    const swapped = collide(b, a);
    return swapped ? { ...swapped, parts: [a.name, b.name], partIds: [a.id, b.id] } : null;
  }
  const edges = [0, 1, 2].map(i =>
    axisEdges(lo[i]!, hi[i]!, [...(a.breaks[i] ?? []), ...(b.breaks[i] ?? [])], a.slanted[i]! || b.slanted[i]!, 60)
  ) as [number[], number[], number[]];
  if ((edges[0].length - 1) * (edges[1].length - 1) * (edges[2].length - 1) > kMaxCells) {
    for (let i = 0; i < 3; i++) if (edges[i]!.length > 61) edges[i] = cellEdges(lo[i]!, hi[i]!, [], 60);
  }
  const w = (a.thicknessAxis >= 0 ? a.thicknessAxis : 2) as 0 | 1 | 2;
  const u = (w === 0 ? 1 : 0) as 0 | 1 | 2;
  const v = (3 - u - w) as 0 | 1 | 2;
  const eu = edges[u],
    ev = edges[v],
    ew = edges[w];
  let volume = 0;
  const min: Vec3 = [Infinity, Infinity, Infinity],
    max: Vec3 = [-Infinity, -Infinity, -Infinity];
  const at: Vec3 = [0, 0, 0];
  const aHoisted = a.thicknessAxis === w;
  for (let i = 0; i < eu.length - 1; i++) {
    const u0 = eu[i]!,
      u1 = eu[i + 1]!;
    at[u] = (u0 + u1) / 2;
    for (let j = 0; j < ev.length - 1; j++) {
      const v0 = ev[j]!,
        v1 = ev[j + 1]!;
      at[v] = (v0 + v1) / 2;
      let runsA: Run[] | null = null;
      if (aHoisted) {
        at[w] = (lo[w] + hi[w]) / 2;
        runsA = clipRuns(materialRuns(a, w, at), lo[w], hi[w]);
        if (!runsA.length) continue;
      }
      const area = (u1 - u0) * (v1 - v0);
      for (let k = 0; k < ew.length - 1; k++) {
        const w0 = ew[k]!,
          w1 = ew[k + 1]!;
        const mw = (w0 + w1) / 2;
        if (runsA) {
          let insideA = false;
          for (let r = 0; r < runsA.length; r++) {
            if (mw >= runsA[r]![0] && mw <= runsA[r]![1]) {
              insideA = true;
              break;
            }
          }
          if (!insideA) continue;
        }
        at[w] = mw;
        if (!runsA) {
          const adx = at[0] - a.pos[0],
            ady = at[1] - a.pos[1],
            adz = at[2] - a.pos[2];
          if (
            !inMaterialFast(
              a,
              a.invX[0] * adx + a.invY[0] * ady + a.invZ[0] * adz,
              a.invX[1] * adx + a.invY[1] * ady + a.invZ[1] * adz,
              a.invX[2] * adx + a.invY[2] * ady + a.invZ[2] * adz
            )
          )
            continue;
        }
        const bdx = at[0] - b.pos[0],
          bdy = at[1] - b.pos[1],
          bdz = at[2] - b.pos[2];
        if (
          !inMaterialFast(
            b,
            b.invX[0] * bdx + b.invY[0] * bdy + b.invZ[0] * bdz,
            b.invX[1] * bdx + b.invY[1] * bdy + b.invZ[1] * bdz,
            b.invX[2] * bdx + b.invY[2] * bdy + b.invZ[2] * bdz
          )
        )
          continue;
        volume += area * (w1 - w0);
        if (u0 < min[u]) min[u] = u0;
        if (u1 > max[u]) max[u] = u1;
        if (v0 < min[v]) min[v] = v0;
        if (v1 > max[v]) max[v] = v1;
        if (w0 < min[w]) min[w] = w0;
        if (w1 > max[w]) max[w] = w1;
      }
    }
  }
  if (volume < kMinVolume) return null;
  return {
    parts: [a.name, b.name],
    partIds: [a.id, b.id],
    at: min.map(round),
    size: max.map((value, n) => round(value - min[n]!)),
    volume: round(volume),
  };
}

/** Where the placed parts sit, and where any two of them would need the same material. Unplaced parts aren't in it. */
export function assemblyReport(given: CadDocument, parts: readonly EvaluatedCadPart[]): CadAssemblyReport | undefined {
  // Evaluation retains sketch outlines; only active solids and their active copies occupy assembly space.
  const document = physicalJoinedCopies(activeDesign(given));
  // Consumed tool families still evaluate to cut their targets, but occupy no physical assembly space.
  const consumed = consumedTools(document);
  const supports = cadDrawnOnSupports(document);
  const placed = document.parts.flatMap(source => {
    if (!isCadBody(document, source) || consumed.has(source.id)) return [];
    const part = parts.find(candidate => candidate.partId === source.id);
    if (!part?.outline.length) return [];
    // Copies are named as CAM names them: the part's name, then a number.
    const copies = (source.copies ?? []).flatMap((copy, index) =>
      copy.placement ? [place(evaluatedPartCopy(part, copy), source.id, cadCopyName(source, index), copy.placement)] : []
    );
    const at = effectivePlacement(source, supports);
    return [...(at ? [place(part, source.id, source.name, at)] : []), ...copies];
  });
  if (!placed.length) return undefined;
  const collisions: CadAssemblyReport['collisions'] = [];
  placed.forEach((a, i) =>
    placed.slice(i + 1).forEach(b => {
      // A slanted or drafted tool taken out of a part by the solid kernel no longer shares its space.
      const solidCut = (into: Placed, tool: Placed) => !!into.part.solidCuts?.some(cut => cut.id.endsWith(`:${tool.id}`));
      if (solidCut(a, b) || solidCut(b, a)) return;
      const found = collide(a, b);
      if (found) collisions.push(found);
    })
  );
  return {
    parts: placed.map(p => ({ name: p.name, at: p.lo.map(round), size: p.hi.map((value, n) => round(value - p.lo[n]!)) })),
    collisions,
  };
}

/** One evaluated piece where the assembly puts it in the end. */
export interface CadAssemblyPiece {
  id: string;
  name: string;
  part: EvaluatedCadPart;
  placement: CadPlacement;
}
export interface CadSweepCollision {
  moving: string;
  fixed: string;
  /** mm short of its final place at which the moving piece first meets the fixed one's material. */
  offset: number;
  /** mm³: at most this much material of the two would have to share space at some point of the travel. */
  volume: number;
}

/** Where `p` has material along the sweep axis, through one point of the cross-section, as intervals in mm. */
function materialRuns(p: Placed, axis: number, at: Vec3): Run[] {
  const dx = at[0] - p.pos[0],
    dy = at[1] - p.pos[1],
    dz = at[2] - p.pos[2];
  const lx = p.invX[0] * dx + p.invY[0] * dy + p.invZ[0] * dz;
  const ly = p.invX[1] * dx + p.invY[1] * dy + p.invZ[1] * dz;
  const lz = p.invX[2] * dx + p.invY[2] * dy + p.invZ[2] * dz;
  const k = p.alongK[axis]!;
  if (k === 2) {
    const sign = p.alongSign[axis]!;
    return mapLocalRunsToWorld(materialZRuns(p, lx, ly), at[axis]! - sign * lz, sign);
  }
  if (k === 0 || k === 1) {
    if (lz < 0 || lz > p.part.thickness) return [];
    const c = k === 0 ? ly : lx;
    let runs = scanlineLoop(p.outline, k, c);
    if (!runs.length) return [];
    for (let i = 0; i < p.holes.length; i++) {
      const h = scanlineLoop(p.holes[i]!, k, c);
      if (h.length) {
        runs = subtractRuns(runs, h);
        if (!runs.length) return [];
      }
    }
    for (let i = 0; i < p.cuts.length; i++) {
      const cut = p.cuts[i]!;
      if (!cut.through && (lz < cut.zLo || lz > cut.zHi)) continue;
      let cutRuns = scanlineLoop(cut.outline, k, c);
      if (!cutRuns.length) continue;
      for (let j = 0; j < cut.islands.length; j++) {
        const islandRuns = scanlineLoop(cut.islands[j]!, k, c);
        if (islandRuns.length) {
          cutRuns = subtractRuns(cutRuns, islandRuns);
          if (!cutRuns.length) break;
        }
      }
      if (cutRuns.length) {
        runs = subtractRuns(runs, cutRuns);
        if (!runs.length) return [];
      }
    }
    const sign = p.alongSign[axis]!;
    return mapLocalRunsToWorld(runs, at[axis]! - sign * (k === 0 ? lx : ly), sign);
  }
  // A turned part: sample along the line evenly, as world coordinates.
  const lo = p.lo[axis]!,
    span = p.hi[axis]! - lo;
  const runs: Run[] = [];
  const step = span / 96;
  const col = axis === 0 ? p.invX : axis === 1 ? p.invY : p.invZ;
  const baseDelta = lo - at[axis]!;
  for (let i = 0; i < 96; i++) {
    const a = lo + i * step,
      b = lo + (i + 1) * step;
    if (b - a < 1e-9) continue;
    const shift = baseDelta + (i + 0.5) * step;
    if (!inMaterialFast(p, lx + col[0] * shift, ly + col[1] * shift, lz + col[2] * shift)) continue;
    const last = runs[runs.length - 1];
    if (last && Math.abs(last[1] - a) < 1e-9) last[1] = b;
    else runs.push([a, b]);
  }
  return runs;
}

/**
 * Where `moving`, travelling together in a straight line along `axis` (0 x, 1 y, 2 z) in the `sign` direction, would
 * pass through the material of a `fixed` piece on its way into its final place. It starts clear of every fixed piece
 * and stops at the final placement, where the pieces only touch.
 *
 * The cross-section is split into cells at both pieces' feature edges; through each cell, each piece's material along
 * the axis is a set of runs, and two runs meet at some point of the travel exactly when their offset ranges overlap. So
 * no offset is sampled and nothing between samples can be missed. Slanted or turned features are sampled evenly.
 */
export function assemblySweepCollisions(
  moving: readonly CadAssemblyPiece[],
  fixed: readonly CadAssemblyPiece[],
  axis: 0 | 1 | 2,
  sign: 1 | -1
): CadSweepCollision[] {
  const placedMoving = moving.map(p => place(p.part, p.id, p.name, p.placement));
  const placedFixed = fixed.map(p => place(p.part, p.id, p.name, p.placement));
  if (!placedMoving.length || !placedFixed.length) return [];
  // Far enough back that the whole group starts clear of every fixed piece along the axis.
  const travel =
    sign > 0
      ? Math.max(0, Math.max(...placedMoving.map(p => p.hi[axis])) - Math.min(...placedFixed.map(p => p.lo[axis]))) + 1
      : Math.max(0, Math.max(...placedFixed.map(p => p.hi[axis])) - Math.min(...placedMoving.map(p => p.lo[axis]))) + 1;
  const across = [0, 1, 2].filter(i => i !== axis) as [number, number];
  const found: CadSweepCollision[] = [];
  for (const m of placedMoving)
    for (const f of placedFixed) {
      const lo = across.map(i => Math.max(m.lo[i]!, f.lo[i]!)),
        hi = across.map(i => Math.min(m.hi[i]!, f.hi[i]!));
      // Pieces that don't overlap across the travel never meet.
      if (lo.some((value, k) => hi[k]! - value < 1e-6)) continue;
      const edges = across.map((i, k) =>
        axisEdges(lo[k]!, hi[k]!, [...(m.breaks[i] ?? []), ...(f.breaks[i] ?? [])], m.slanted[i]! || f.slanted[i]!)
      );
      if ((edges[0]!.length - 1) * (edges[1]!.length - 1) > kMaxSweepCells) {
        if (edges[0]!.length > 101) edges[0] = cellEdges(lo[0]!, hi[0]!, [], 100);
        if (edges[1]!.length > 101) edges[1] = cellEdges(lo[1]!, hi[1]!, [], 100);
      }
      let volume = 0,
        first = Infinity;
      const at: Vec3 = [0, 0, 0];
      for (let i = 0; i < edges[0]!.length - 1; i++) {
        const e00 = edges[0]![i]!,
          e01 = edges[0]![i + 1]!;
        at[across[0]] = (e00 + e01) / 2;
        const d0 = e01 - e00;
        for (let j = 0; j < edges[1]!.length - 1; j++) {
          const e10 = edges[1]![j]!,
            e11 = edges[1]![j + 1]!;
          at[across[1]] = (e10 + e11) / 2;
          const runsF = materialRuns(f, axis, at);
          if (!runsF.length) continue;
          const runsM = materialRuns(m, axis, at);
          if (!runsM.length) continue;
          const area = d0 * (e11 - e10);
          for (const [a1, a2] of runsM)
            for (const [b1, b2] of runsF) {
              // The moved run is [a1, a2] - sign·s; the offsets s at which it overlaps [b1, b2], within the travel.
              const start = Math.max(1e-6, sign > 0 ? a1 - b2 : b1 - a2),
                end = Math.min(travel, sign > 0 ? a2 - b1 : b2 - a1);
              if (end - start < 1e-6) continue;
              const overlap = (s: number) => Math.max(0, Math.min(a2 - sign * s, b2) - Math.max(a1 - sign * s, b1));
              const kinks = (sign > 0 ? [a1 - b1, a2 - b2] : [b1 - a1, b2 - a2]).filter(s => s > start && s < end);
              volume += area * Math.max(overlap(start), overlap(end), ...kinks.map(overlap));
              first = Math.min(first, start);
            }
        }
      }
      if (volume >= kMinVolume) found.push({ moving: m.name, fixed: f.name, offset: round(first), volume: round(volume) });
    }
  return found;
}
