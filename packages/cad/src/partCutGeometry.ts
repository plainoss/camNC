import { certifiedToolProfile } from './certifiedToolProfile';
import { polygonArea } from './geometry';
import { occupiedToolBoxes } from './occupiedToolBoxes';
import { rotateVector, type Vec3 } from './placement';
import type { CadPart, CadPlacement, CadPoint, EvaluatedCadPart } from './types';

export const kSquare = 1e-6;
/** Why a tool can't be cut in boxes: it's round or slanted, which its own outline can still cut. */
export const kNotSquare = "isn't square-cornered and straight-sided";

export const conjugate = ([x, y, z, w]: readonly number[]) => [-x!, -y!, -z!, w!];

export const toWorld = (placement: CadPlacement, point: Vec3): Vec3 => {
  const turned = rotateVector(placement.rotation, point);
  return [turned[0] + placement.position[0], turned[1] + placement.position[1], turned[2] + placement.position[2]];
};

export const toLocal = (placement: CadPlacement, point: Vec3): Vec3 =>
  rotateVector(conjugate(placement.rotation), [
    point[0] - placement.position[0],
    point[1] - placement.position[1],
    point[2] - placement.position[2],
  ]);

/** A counterclockwise loop moved out by `by` mm on every side, its corners mitred; a negative `by` moves it in. */
export function grown(loop: CadPoint[], by: number): CadPoint[] {
  if (!by) return loop;
  const normal = (a: CadPoint, b: CadPoint) => {
    const length = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    return { x: (b.y - a.y) / length, y: -(b.x - a.x) / length };
  };
  return loop.map((point, i) => {
    const before = normal(loop[(i + loop.length - 1) % loop.length]!, point),
      after = normal(point, loop[(i + 1) % loop.length]!);
    // Where the two edges moved out meet; a sharp spike is capped at four times the distance.
    const scale = Math.min(4, 1 / Math.max(0.25, (1 + before.x * after.x + before.y * after.y) / 2));
    return { x: point.x + ((before.x + after.x) / 2) * by * scale, y: point.y + ((before.y + after.y) / 2) * by * scale };
  });
}

/** The part's box in its own frame: its outline's extent, and its thickness. */
export function box(part: EvaluatedCadPart): [Vec3, Vec3] {
  const xs = part.outline.map(p => p.x),
    ys = part.outline.map(p => p.y);
  return [
    [Math.min(...xs), Math.min(...ys), 0],
    [Math.max(...xs), Math.max(...ys), part.thickness],
  ];
}

/** Whether one placement's axes each lie along one of the other's, as panels in a carcass do. */
export function square(a: CadPlacement, b: CadPlacement): boolean {
  return (
    [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ] as Vec3[]
  ).every(axis => {
    const turned = rotateVector(conjugate(a.rotation), rotateVector(b.rotation, axis));
    return turned.filter(c => Math.abs(Math.abs(c) - 1) < kSquare).length === 1;
  });
}

/** Clips a 2D polygon against the XY rectangle `[lo, hi]`. */
export function clipWithin(polygon: CadPoint[], lo: Vec3, hi: Vec3): CadPoint[] {
  const edges: [(p: CadPoint) => number, (a: CadPoint, b: CadPoint) => CadPoint][] = [
    [p => p.x - lo[0], (a, b) => ({ x: lo[0], y: a.y + ((b.y - a.y) * (lo[0] - a.x)) / (b.x - a.x) })],
    [p => hi[0] - p.x, (a, b) => ({ x: hi[0], y: a.y + ((b.y - a.y) * (hi[0] - a.x)) / (b.x - a.x) })],
    [p => p.y - lo[1], (a, b) => ({ x: a.x + ((b.x - a.x) * (lo[1] - a.y)) / (b.y - a.y), y: lo[1] })],
    [p => hi[1] - p.y, (a, b) => ({ x: a.x + ((b.x - a.x) * (hi[1] - a.y)) / (b.y - a.y), y: hi[1] })],
  ];
  let points = polygon;
  for (const [inside, meet] of edges) {
    const kept: CadPoint[] = [];
    points.forEach((p, i) => {
      const q = points[(i + 1) % points.length]!;
      if (inside(p) >= 0) kept.push(p);
      if (inside(p) >= 0 !== inside(q) >= 0) kept.push(meet(p, q));
    });
    points = kept;
  }
  return points;
}

/** How much of a polygon lies inside a rectangle. */
export function areaWithin(polygon: CadPoint[], lo: Vec3, hi: Vec3): number {
  const points = clipWithin(polygon, lo, hi);
  return points.length < 3 ? 0 : Math.abs(polygonArea(points));
}

/** A continuous layer or side strip that connects the fingers of a face-sketched board. */
export function splitBackbone(part: EvaluatedCadPart, boxes: [Vec3, Vec3][], axis: 0 | 1, clearance: number): boolean {
  const lo = [0, 1, 2].map(a => Math.min(...boxes.map(bounds => bounds[0][a]!))) as Vec3;
  const hi = [0, 1, 2].map(a => Math.max(...boxes.map(bounds => bounds[1][a]!))) as Vec3;
  if (lo[2] > clearance + kSquare || hi[2] + clearance < part.thickness - kSquare) return true;
  const across = axis === 0 ? 1 : 0;
  const [bottom, top] = box(part);
  return [
    [bottom[across], lo[across] - clearance],
    [hi[across] + clearance, top[across]],
  ].some(([from, to]) => {
    if (to! - from! <= kSquare) return false;
    const low: Vec3 = [...lo],
      high: Vec3 = [...hi];
    low[across] = from!;
    high[across] = to!;
    const area = (high[0] - low[0]) * (high[1] - low[1]);
    const material = areaWithin(part.outline, low, high) - part.holes.reduce((sum, hole) => sum + areaWithin(hole, low, high), 0);
    return material >= area - Math.max(area * 1e-6, kSquare);
  });
}

/** A box in one part's frame, seen in another's: both square to each other, so it's still a box. */
export function carry(from: CadPlacement, to: CadPlacement, [lo, hi]: [Vec3, Vec3]): [Vec3, Vec3] {
  const corners = [0, 1, 2, 3, 4, 5, 6, 7].map(i =>
    toLocal(to, toWorld(from, [i & 1 ? hi[0] : lo[0], i & 2 ? hi[1] : lo[1], i & 4 ? hi[2] : lo[2]]))
  );
  return [
    [0, 1, 2].map(a => Math.min(...corners.map(c => c[a]!))) as Vec3,
    [0, 1, 2].map(a => Math.max(...corners.map(c => c[a]!))) as Vec3,
  ];
}

/**
 * Crossing half-lap spans for pointed or curved silhouettes (`kNotSquare` fallback): projects filled runs along the
 * shared crossing axis (`axisInTool`) inside the mating board's thickness band so orthogonal trees, stars, and bells
 * interlock with half-lap slots cleanly.
 */
export function halfLapBoxes(
  tool: EvaluatedCadPart,
  toolAt: CadPlacement,
  into: EvaluatedCadPart,
  intoAt: CadPlacement,
  axisInTool: 0 | 1,
  occupied = false,
  source?: CadPart
): { boxes: [Vec3, Vec3][] } | { refused: string } {
  if (occupied && source) tool = certifiedToolProfile(tool, source);
  const [tlo, thi] = box(tool);
  const [rlo, rhi] = carry(intoAt, toolAt, box(into));
  const lo = [0, 1, 2].map(a => Math.max(tlo[a]!, rlo[a]!)) as Vec3,
    hi = [0, 1, 2].map(a => Math.min(thi[a]!, rhi[a]!)) as Vec3;
  if (lo.some((value, a) => hi[a]! - value < kSquare)) return { boxes: [] };
  const slack = Math.max((hi[0] - lo[0]) * (hi[1] - lo[1]) * 1e-6, kSquare);
  const ownCut = (tool.cuts ?? []).some(cut => {
    const [bottom, top] = cut.side === 'top' ? [tool.thickness - cut.to, tool.thickness - cut.from] : [cut.from, cut.to];
    return top > lo[2] + kSquare && bottom < hi[2] - kSquare && areaWithin(cut.outline, lo, hi) > slack;
  });
  if (ownCut) return { refused: 'has a cut of its own' };

  const clipped = clipWithin(tool.outline, lo, hi);
  if (clipped.length < 3 || Math.abs(polygonArea(clipped)) <= slack) return { boxes: [] };
  const netMaterial = areaWithin(tool.outline, lo, hi) - tool.holes.reduce((sum, hole) => sum + areaWithin(hole, lo, hi), 0);
  if (netMaterial <= slack) return { boxes: [] };
  const coord = (p: CadPoint) => Math.round((axisInTool === 0 ? p.x : p.y) * 1e6) / 1e6;
  const loStop = Math.round(lo[axisInTool]! * 1e6) / 1e6;
  const hiStop = Math.round(hi[axisInTool]! * 1e6) / 1e6;
  const stops = [...new Set([loStop, hiStop, ...clipped.map(coord)])]
    .filter(v => v >= loStop - kSquare && v <= hiStop + kSquare)
    .sort((a, b) => a - b);

  const spans: Array<[number, number]> = [];
  for (let i = 0; i + 1 < stops.length; i++) {
    const from = stops[i]!,
      to = stops[i + 1]!;
    if (to - from <= kSquare) continue;
    const stripLo: Vec3 = [...lo],
      stripHi: Vec3 = [...hi];
    stripLo[axisInTool] = from;
    stripHi[axisInTool] = to;
    const stripSlack = Math.max((stripHi[0] - stripLo[0]) * (stripHi[1] - stripLo[1]) * 1e-6, kSquare);
    // Use tool.outline (not holes) for spans so a centered hanging hole does not split a continuous half-lap seam
    // into trapped interior slots.
    if (areaWithin(tool.outline, stripLo, stripHi) <= stripSlack) continue;
    const prev = spans.at(-1);
    if (prev && from <= prev[1] + kSquare) prev[1] = to;
    else spans.push([from, to]);
  }
  return {
    boxes: spans.map(([from, to]) => {
      const boxLo: Vec3 = [...lo],
        boxHi: Vec3 = [...hi];
      boxLo[axisInTool] = from;
      boxHi[axisInTool] = to;
      return carry(toolAt, intoAt, [boxLo, boxHi]);
    }),
  };
}

/**
 * What a tool fills where it reaches into a target, as boxes in the target's frame: its outline within the target, in
 * rectangles, as deep as it reaches. A shouldered tenon fills only its tenon there, and a comb one box per finger. A
 * tool whose outline there isn't made of square corners and straight sides, or that has a cut of its own there, is
 * refused.
 */
export function toolBoxes(
  tool: EvaluatedCadPart,
  toolAt: CadPlacement,
  into: EvaluatedCadPart,
  intoAt: CadPlacement,
  occupied = false,
  source?: CadPart
): { boxes: [Vec3, Vec3][] } | { refused: string } {
  if (occupied && source) tool = certifiedToolProfile(tool, source);
  const [tlo, thi] = box(tool);
  const [rlo, rhi] = carry(intoAt, toolAt, box(into));
  const lo = [0, 1, 2].map(a => Math.max(tlo[a]!, rlo[a]!)) as Vec3,
    hi = [0, 1, 2].map(a => Math.min(thi[a]!, rhi[a]!)) as Vec3;
  if (lo.some((value, a) => hi[a]! - value < kSquare)) return { boxes: [] };
  if (occupied) {
    const found = occupiedToolBoxes(tool, lo, hi);
    return 'refused' in found ? found : { boxes: found.boxes.map(bounds => carry(toolAt, intoAt, bounds)) };
  }
  // Split the reach into cells along every corner of the tool's outline and holes inside it, and keep the filled ones.
  const stops = (values: number[], from: number, to: number) =>
    [...new Set([from, to, ...values.filter(v => v > from + kSquare && v < to - kSquare)].map(v => Math.round(v * 1e6) / 1e6))].sort(
      (a, b) => a - b
    );
  const loops = [tool.outline, ...tool.holes];
  const xs = stops(
      loops.flatMap(loop => loop.map(p => p.x)),
      lo[0],
      hi[0]
    ),
    ys = stops(
      loops.flatMap(loop => loop.map(p => p.y)),
      lo[1],
      hi[1]
    );
  // A curved tool would split into slivers that aren't what it fills.
  const curved = kNotSquare;
  if ((xs.length - 1) * (ys.length - 1) > 400) return { refused: curved };
  const slack = Math.max((hi[0] - lo[0]) * (hi[1] - lo[1]) * 1e-6, kSquare);
  // Each cell is all tool or none of it; one only partly filled means a slanted or curved side, which no box fits.
  const filled: boolean[][] = [];
  for (let j = 0; j + 1 < ys.length; j++) {
    filled.push([]);
    for (let i = 0; i + 1 < xs.length; i++) {
      const cellLo: Vec3 = [xs[i]!, ys[j]!, 0],
        cellHi: Vec3 = [xs[i + 1]!, ys[j + 1]!, 0];
      const covered =
        areaWithin(tool.outline, cellLo, cellHi) - tool.holes.reduce((sum, hole) => sum + areaWithin(hole, cellLo, cellHi), 0);
      const cell = (cellHi[0] - cellLo[0]) * (cellHi[1] - cellLo[1]);
      if (covered > slack && covered < cell - slack) return { refused: curved };
      filled[j]!.push(covered >= cell - slack);
    }
  }
  // Runs of filled cells along each row, then runs the same width stacked up into rectangles.
  const rectangles: { x0: number; x1: number; y0: number; y1: number }[] = [];
  for (let j = 0; j + 1 < ys.length; j++) {
    const y0 = ys[j]!,
      y1 = ys[j + 1]!;
    for (let i = 0; i + 1 < xs.length; i++) {
      if (!filled[j]![i]) continue;
      let k = i + 1;
      while (k + 1 < xs.length && filled[j]![k]) k++;
      const x0 = xs[i]!,
        x1 = xs[k]!;
      const below = rectangles.find(r => r.y1 === y0 && r.x0 === x0 && r.x1 === x1);
      if (below) below.y1 = y1;
      else rectangles.push({ x0, x1, y0, y1 });
      i = k - 1;
    }
  }
  const ownCut = (tool.cuts ?? []).some(cut => {
    const [bottom, top] = cut.side === 'top' ? [tool.thickness - cut.to, tool.thickness - cut.from] : [cut.from, cut.to];
    return top > lo[2] + kSquare && bottom < hi[2] - kSquare && areaWithin(cut.outline, lo, hi) > slack;
  });
  if (ownCut) return { refused: 'has a cut of its own' };
  return {
    boxes: rectangles.map(r =>
      carry(toolAt, intoAt, [
        [r.x0, r.y0, lo[2]],
        [r.x1, r.y1, hi[2]],
      ])
    ),
  };
}

/**
 * A tool standing on a target's face, its sketch's plane parallel to the target's, cuts its own outline in, whatever its
 * shape: a round dowel makes a round hole. Its outline and holes are carried into the target's frame, and its reach is
 * how far it goes in from that face. None when it isn't parallel or doesn't reach in.
 */
export function toolOutlineCut(
  tool: EvaluatedCadPart,
  toolAt: CadPlacement,
  into: EvaluatedCadPart,
  intoAt: CadPlacement
): { outline: CadPoint[]; islands: CadPoint[][]; lo: number; hi: number } | null {
  const normal = rotateVector(conjugate(intoAt.rotation), rotateVector(toolAt.rotation, [0, 0, 1]));
  if (Math.abs(Math.abs(normal[2]) - 1) > kSquare) return null;
  const carried = (loop: CadPoint[], z: number) => loop.map(p => toLocal(intoAt, toWorld(toolAt, [p.x, p.y, z])));
  const bottom = carried(tool.outline, 0),
    top = carried(tool.outline, tool.thickness);
  const lo = Math.max(0, Math.min(bottom[0]![2], top[0]![2])),
    hi = Math.min(into.thickness, Math.max(bottom[0]![2], top[0]![2]));
  if (hi - lo < kSquare) return null;
  const flat = (points: Vec3[]) => {
    const loop = points.map(([x, y]) => ({ x, y }));
    return polygonArea(loop) < 0 ? loop.reverse() : loop;
  };
  const outline = flat(bottom);
  const [ilo, ihi] = box(into);
  if (areaWithin(outline, ilo, ihi) < kSquare) return null;
  return { outline, islands: tool.holes.map(hole => flat(carried(hole, 0)).reverse()), lo, hi };
}
