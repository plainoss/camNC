import type { PathsD } from 'clipper2-ts';
import { bounds2, clipLines, intersect, offset, type Vec3 } from './geom';
import { cuttingWith, offsetToleranceFor } from './passPlanning';
import type { CamSettings, Operation, Pass, Tool } from './toolpathTypes';

/**
 * What a ball end needs to finish a part's sloped faces: the part's surface as a 3-axis bit sees it, and where the
 * slopes are.
 */
export interface SlopeSurface {
  /** The part's triangles that don't face down: what the ball may touch from above. */
  triangles: [Vec3, Vec3, Vec3][];
  /** The sloped faces, top view. */
  region: PathsD;
  /** The direction the slopes fall in, top view, unit length: the ball runs across it, along the slopes' contours. */
  fall: { x: number; y: number };
}

/** The scallop a ball end leaves between its lines on a flat face, mm; on a slope the lines are closer along it. */
export const kSlopeScallop = 0.01;
/** Spacing of the points along a line that the ball's height is found at, mm, before straight runs are merged. */
const kSample = 0.25;
/** How far a merged point may be off the straight line between its neighbours, mm. */
const kMergeTolerance = 0.002;

/**
 * Where a ball end's tip goes down to at each point, over a set of triangles: it drops onto them from above and stops
 * at the first one it touches, at a face, an edge or a corner. It never goes below the surface.
 */
export class BallDrop {
  private readonly cells = new Map<string, number[]>();
  private readonly cell: number;
  private readonly tris: { a: Vec3; b: Vec3; c: Vec3; n: Vec3 | undefined }[];

  constructor(
    triangles: readonly [Vec3, Vec3, Vec3][],
    readonly radius: number
  ) {
    this.cell = Math.max(2 * radius, 2);
    this.tris = triangles.map(([a, b, c]) => {
      const u: Vec3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
      const v: Vec3 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
      const n: Vec3 = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      const len = Math.hypot(...n);
      // Only a face that looks up can carry the ball on its face; walls touch it at their edges.
      return { a, b, c, n: len > 1e-12 && n[2] / len > 1e-6 ? ([n[0] / len, n[1] / len, n[2] / len] as Vec3) : undefined };
    });
    this.tris.forEach((t, i) => {
      const xs = [t.a[0], t.b[0], t.c[0]],
        ys = [t.a[1], t.b[1], t.c[1]];
      const [x0, x1] = [Math.floor((Math.min(...xs) - radius) / this.cell), Math.floor((Math.max(...xs) + radius) / this.cell)];
      const [y0, y1] = [Math.floor((Math.min(...ys) - radius) / this.cell), Math.floor((Math.max(...ys) + radius) / this.cell)];
      for (let x = x0; x <= x1; x++)
        for (let y = y0; y <= y1; y++) {
          const key = `${x},${y}`;
          const list = this.cells.get(key);
          if (list) list.push(i);
          else this.cells.set(key, [i]);
        }
    });
  }

  /** The tip's height with the ball's axis at (x, y); -Infinity where nothing is under the ball. */
  tipAt(x: number, y: number): number {
    const r = this.radius;
    let centre = -Infinity;
    const vertex = (p: Vec3) => {
      const d2 = (p[0] - x) ** 2 + (p[1] - y) ** 2;
      if (d2 <= r * r) centre = Math.max(centre, p[2] + Math.sqrt(r * r - d2));
    };
    const edge = (p: Vec3, q: Vec3) => {
      const ex = q[0] - p[0],
        ey = q[1] - p[1];
      const L = Math.hypot(ex, ey);
      if (L < 1e-9) return;
      const ux = ex / L,
        uy = ey / L;
      // Along the edge to the foot of the axis, and the axis's distance off it, top view.
      const s0 = (x - p[0]) * ux + (y - p[1]) * uy;
      const d = Math.abs((x - p[0]) * uy - (y - p[1]) * ux);
      if (d >= r) return;
      // The ball cut by the edge's vertical plane is a circle of radius rr; it rests on the edge's line there.
      const rr = Math.sqrt(r * r - d * d);
      const m = (q[2] - p[2]) / L;
      const k = Math.sqrt(1 + m * m);
      const s = s0 + (rr * m) / k;
      if (s < 0 || s > L) return;
      centre = Math.max(centre, p[2] + m * s0 + rr * k);
    };
    for (const i of this.cells.get(`${Math.floor(x / this.cell)},${Math.floor(y / this.cell)}`) ?? []) {
      const t = this.tris[i]!;
      if (t.n) {
        // The ball touches the face's plane at the point r along its normal from the centre.
        const px = x - r * t.n[0],
          py = y - r * t.n[1];
        if (inTriangle(px, py, t.a, t.b, t.c)) {
          const planeZ = t.a[2] - (t.n[0] * (px - t.a[0]) + t.n[1] * (py - t.a[1])) / t.n[2];
          centre = Math.max(centre, planeZ + r * t.n[2]);
        }
      }
      vertex(t.a);
      vertex(t.b);
      vertex(t.c);
      edge(t.a, t.b);
      edge(t.b, t.c);
      edge(t.c, t.a);
    }
    return centre - r;
  }
}

function inTriangle(x: number, y: number, a: Vec3, b: Vec3, c: Vec3): boolean {
  const d1 = (x - b[0]) * (a[1] - b[1]) - (a[0] - b[0]) * (y - b[1]);
  const d2 = (x - c[0]) * (b[1] - c[1]) - (b[0] - c[0]) * (y - c[1]);
  const d3 = (x - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (y - a[1]);
  const neg = d1 < -1e-12 || d2 < -1e-12 || d3 < -1e-12;
  const pos = d1 > 1e-12 || d2 > 1e-12 || d3 > 1e-12;
  return !(neg && pos);
}

/** The points of a straight run from `a` to `b`, the ball's tip on the surface; split where nothing is under it. */
function onSurface(drop: BallDrop, a: { x: number; y: number }, b: { x: number; y: number }, top: number): Vec3[][] {
  const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / kSample));
  const runs: Vec3[][] = [];
  let run: Vec3[] = [];
  for (let i = 0; i <= n; i++) {
    const x = a.x + ((b.x - a.x) * i) / n,
      y = a.y + ((b.y - a.y) * i) / n;
    const z = drop.tipAt(x, y);
    if (!Number.isFinite(z)) {
      if (run.length > 1) runs.push(run);
      run = [];
      continue;
    }
    run.push([x, y, Math.min(z, top)]);
  }
  if (run.length > 1) runs.push(run);
  return runs.map(merged);
}

/** Drops the points that lie on the straight line between their neighbours. */
function merged(pts: Vec3[]): Vec3[] {
  if (pts.length < 3) return pts;
  const out: Vec3[] = [pts[0]!];
  for (let i = 1; i < pts.length - 1; i++) {
    const a = out[out.length - 1]!,
      p = pts[i]!,
      b = pts[i + 1]!;
    const ab: Vec3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const len2 = ab[0] ** 2 + ab[1] ** 2 + ab[2] ** 2;
    const t = len2 ? ((p[0] - a[0]) * ab[0] + (p[1] - a[1]) * ab[1] + (p[2] - a[2]) * ab[2]) / len2 : 0;
    const off = Math.hypot(a[0] + t * ab[0] - p[0], a[1] + t * ab[1] - p[1], a[2] + t * ab[2] - p[2]);
    if (off > kMergeTolerance) out.push(p);
  }
  out.push(pts[pts.length - 1]!);
  return out;
}

/**
 * A part's sloped faces finished with a ball end, after the flat bits have cut them in steps: lines along the slopes'
 * contours, close enough that the ball leaves a scallop of at most `kSlopeScallop` between them, its tip dropped onto
 * the part's surface at every point so it never cuts into the part. Line to line it stays down where the step between
 * them is short, following the surface there too.
 */
export function slopeFinishOperation(
  surface: SlopeSurface,
  footprint: PathsD,
  top: number,
  bit: Tool,
  settings: CamSettings,
  inset = 0
): Operation | undefined {
  const s = cuttingWith(bit, settings);
  const r = bit.diameter / 2;
  const tolerance = offsetToleranceFor(s);
  // The ball's axis goes as far past a slope as its radius: it touches the foot of the slope from over the floor.
  const reach = offset(surface.region, r + 0.05, tolerance);
  const within = inset ? offset(footprint, -inset, tolerance) : footprint;
  const region = intersect(reach, within);
  if (!region.length) return undefined;
  const drop = new BallDrop(surface.triangles, r);
  // On a flat face a ball r leaves a scallop h between lines w apart where w² ≈ 8 r h; a slope only makes it smaller.
  const step = Math.min(bit.diameter / 4, Math.sqrt(8 * r * kSlopeScallop));
  const across = surface.fall,
    along = { x: -across.y, y: across.x };
  // The region in the lines' own frame: u along the lines, v across them.
  const corners = region.flatMap(path => path.map(p => ({ u: p.x * along.x + p.y * along.y, v: p.x * across.x + p.y * across.y })));
  const b = bounds2([corners.map(c => ({ x: c.u, y: c.v }))]);
  const lines: PathsD = [];
  for (let v = b.minY + step / 2, k = 0; v < b.maxY; v += step, k++) {
    const from = { x: (b.minX - 1) * along.x + v * across.x, y: (b.minX - 1) * along.y + v * across.y };
    const to = { x: (b.maxX + 1) * along.x + v * across.x, y: (b.maxX + 1) * along.y + v * across.y };
    // Zigzag: every other line the other way.
    lines.push(k % 2 ? [to, from] : [from, to]);
  }
  if (lines.length > 4000) return undefined;
  const feed = s.finishFeed ?? s.feed;
  const passes: Pass[] = [];
  let current: Vec3[] | undefined;
  const flush = () => {
    if (current && current.length > 1)
      passes.push({
        pts: current,
        feeds: [s.plungeFeed, ...current.slice(1).map(() => feed)],
        phase: 'finish',
        entry: 'plunge',
        link: 'retract',
      });
    current = undefined;
  };
  for (const line of lines) {
    const dir = { x: line[1]!.x - line[0]!.x, y: line[1]!.y - line[0]!.y };
    // Clipping may turn a piece round; keep each the way its line runs, in the line's order.
    const pieces = clipLines([line], region)
      .map(piece => {
        const [p, q] = [piece[0]!, piece[piece.length - 1]!];
        return (q.x - p.x) * dir.x + (q.y - p.y) * dir.y < 0 ? [...piece].reverse() : piece;
      })
      .sort((p, q) => (p[0]!.x - q[0]!.x) * dir.x + (p[0]!.y - q[0]!.y) * dir.y);
    for (const piece of pieces) {
      for (const run of onSurface(drop, piece[0]!, piece[piece.length - 1]!, top)) {
        const last = current?.[current.length - 1];
        const first = run[0]!;
        // A short step from the last line's end: across the surface, staying down, if it is under the ball all the way.
        const link =
          last && Math.hypot(first[0] - last[0], first[1] - last[1]) <= 2 * step
            ? onSurface(drop, { x: last[0], y: last[1] }, { x: first[0], y: first[1] }, top)
            : [];
        if (current && link.length === 1 && link[0]!.length > 1) {
          current.push(...link[0]!.slice(1, -1), ...run);
        } else {
          flush();
          current = [...run];
        }
      }
    }
  }
  flush();
  if (!passes.length) return undefined;
  return {
    name: 'Slope finish',
    kind: 'profile',
    // A finishing pass over the part's faces, not an outline: nothing holding a part reads it as one.
    feature: 'pocket',
    tool: bit,
    title: `Sloped faces, ball end ⌀${+bit.diameter.toFixed(2)} finish`,
    passes,
  };
}
