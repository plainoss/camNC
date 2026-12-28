import { distPointSeg, type PathsD, type Pt, type Vec3 } from './geom';
import type { Operation } from './toolpaths';

const cross = (a: Pt, b: Pt, c: Pt) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);

function segmentDistance(a: Pt, b: Pt, c: Pt, d: Pt): number {
  const [abc, abd, cda, cdb] = [cross(a, b, c), cross(a, b, d), cross(c, d, a), cross(c, d, b)];
  if (((abc > 0 && abd < 0) || (abc < 0 && abd > 0)) && ((cda > 0 && cdb < 0) || (cda < 0 && cdb > 0))) return 0;
  return Math.min(
    distPointSeg(a.x, a.y, c.x, c.y, d.x, d.y),
    distPointSeg(b.x, b.y, c.x, c.y, d.x, d.y),
    distPointSeg(c.x, c.y, a.x, a.y, b.x, b.y),
    distPointSeg(d.x, d.y, a.x, a.y, b.x, b.y)
  );
}

function insideOutline(point: Pt, outline: PathsD[number]): boolean {
  let winding = 0;
  for (let i = 0; i < outline.length; i++) {
    const a = outline[i]!,
      b = outline[(i + 1) % outline.length]!,
      side = cross(a, b, point);
    if (a.y <= point.y && b.y > point.y && side > 0) winding++;
    else if (a.y > point.y && b.y <= point.y && side < 0) winding--;
  }
  return winding !== 0;
}

/** Complete pocket cutter envelopes, including start disks and implicit direct links, against raw neighbor outlines. */
export function pocketOperationClashes(
  operation: Operation,
  neighbors: PathsD,
  toBoard: (point: Vec3) => Vec3,
  tolerance = 0.05,
  neighborHoles: PathsD = [],
  holesPerNeighbor?: PathsD[]
): boolean {
  if (!neighbors.length) return false;
  const radius = operation.tool.diameter / 2 + tolerance;
  if (!Number.isFinite(radius) || radius <= 0 || !Number.isFinite(tolerance) || tolerance < 0)
    throw new Error('Pocket neighbor checks require a positive cutter radius and nonnegative finite tolerance');
  const validLoops = (loops: PathsD) =>
    loops.every(outline => outline.length >= 3 && outline.every(point => Number.isFinite(point.x) && Number.isFinite(point.y)));
  if (!validLoops(neighbors) || !validLoops(neighborHoles) || (holesPerNeighbor && !holesPerNeighbor.every(validLoops)))
    throw new Error('Pocket neighbor keepouts require finite polygon outlines');
  const toObstacles = (loops: PathsD) =>
    loops.map(outline => ({
      outline,
      bounds: outline.reduce(
        (box, point) => ({
          x0: Math.min(box.x0, point.x),
          y0: Math.min(box.y0, point.y),
          x1: Math.max(box.x1, point.x),
          y1: Math.max(box.y1, point.y),
        }),
        { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity }
      ),
    }));
  const holeObstacles = toObstacles(neighborHoles);
  const rawObstacles = toObstacles(neighbors);
  const obstacles = rawObstacles.map((o, i) => ({
    ...o,
    // Only subtract enclosing holes owned by this neighbor obstacle so sibling parts inside the same hole remain solid stock.
    holes: holesPerNeighbor
      ? toObstacles(holesPerNeighbor[i] ?? [])
      : holeObstacles.filter(
          h =>
            h.bounds.x0 >= o.bounds.x0 - 1e-6 &&
            h.bounds.x1 <= o.bounds.x1 + 1e-6 &&
            h.bounds.y0 >= o.bounds.y0 - 1e-6 &&
            h.bounds.y1 <= o.bounds.y1 + 1e-6 &&
            insideOutline(h.outline[0]!, o.outline)
        ),
  }));
  const inBounds = (pt: Pt, b: { x0: number; y0: number; x1: number; y1: number }) =>
    pt.x >= b.x0 && pt.x <= b.x1 && pt.y >= b.y0 && pt.y <= b.y1;
  const inObs = (pt: Pt, o: (typeof rawObstacles)[number]) => inBounds(pt, o.bounds) && insideOutline(pt, o.outline);
  const segHitsObstacle = (a: Pt, b: Pt, { outline, bounds }: (typeof rawObstacles)[number]) => {
    if (
      Math.max(a.x, b.x) + radius < bounds.x0 ||
      Math.min(a.x, b.x) - radius > bounds.x1 ||
      Math.max(a.y, b.y) + radius < bounds.y0 ||
      Math.min(a.y, b.y) - radius > bounds.y1
    )
      return false;
    return outline.some((point, index) => {
      const distance = segmentDistance(a, b, point, outline[(index + 1) % outline.length]!);
      return !Number.isFinite(distance) || distance <= radius;
    });
  };
  const inSolidStock = (pt: Pt) => obstacles.some(o => inObs(pt, o) && !o.holes.some(h => inObs(pt, h)));
  const clashes = (from: Vec3, to: Vec3) => {
    const aa = toBoard(from),
      bb = toBoard(to);
    const a = { x: aa[0], y: aa[1] },
      b = { x: bb[0], y: bb[1] };
    if (inSolidStock(a) || inSolidStock(b)) return true;
    return obstacles.some(o => segHitsObstacle(a, b, o)) || holeObstacles.some(h => segHitsObstacle(a, b, h));
  };
  let last: Vec3 | undefined;
  for (const pass of operation.passes) {
    const first = pass.pts[0];
    if (!first) continue;
    if (clashes(first, first) || (last && pass.link === 'direct' && clashes(last, first))) return true;
    for (let i = 1; i < pass.pts.length; i++) if (clashes(pass.pts[i - 1]!, pass.pts[i]!)) return true;
    last = pass.pts.at(-1);
  }
  return false;
}
