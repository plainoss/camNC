export type P2 = { x: number; y: number };
export type Side = 'left' | 'right' | 'bottom' | 'top';
export type Spot = { at: P2; dir: P2; out: { far: P2; side: Side } };

/** Tabs stay this far from a corner (along the edge): a tab right at a corner is hard to cut off cleanly. */
export const kCornerClear = 10;
/** A tool gets at a tab from this far either side of square to the edge, degrees. */
const kReachFan = [0, -20, 20, -40, 40].map(d => (d * Math.PI) / 180);
const kWidthBand = 15;
/** One step of a curve turns less than this, degrees: more is a corner, however finely the rest is tessellated. */
const kCornerTurn = 20;
/** A curve turns at most this within `clear` mm either side of a tab, degrees: gentler than a rounded corner. */
const kCurveTurn = 75;

/** The point of a closed path nearest to `q`. */
export function nearestOnLoop(loop: P2[], q: P2): P2 {
  let best = loop[0] ?? q,
    d = Infinity;
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i]!,
      b = loop[(i + 1) % loop.length]!;
    const dx = b.x - a.x,
      dy = b.y - a.y;
    const l2 = dx * dx + dy * dy;
    const t = l2 ? Math.min(1, Math.max(0, ((q.x - a.x) * dx + (q.y - a.y) * dy) / l2)) : 0;
    const p = { x: a.x + t * dx, y: a.y + t * dy };
    const e = Math.hypot(p.x - q.x, p.y - q.y);
    if (e < d) [best, d] = [p, e];
  }
  return best;
}

/** The point `dist` along a path from its start (its end if it's shorter). */
export function alongLoop(loop: P2[], dist: number): P2 {
  for (let i = 1; i < loop.length; i++) {
    const a = loop[i - 1]!,
      b = loop[i]!;
    const l = Math.hypot(b.x - a.x, b.y - a.y);
    if (l >= dist) return { x: a.x + ((b.x - a.x) * dist) / (l || 1), y: a.y + ((b.y - a.y) * dist) / (l || 1) };
    dist -= l;
  }
  return loop[loop.length - 1]!;
}

/** The point just past the cut on the side away from the part, and which side of the part that is. */
export function outward(c: { at: P2; dir: P2 }, r: number, ccw: boolean): { far: P2; side: Side } {
  const l = Math.hypot(c.dir.x, c.dir.y) || 1;
  // Away from the part: to the right of a counterclockwise path, the left of a clockwise one.
  const n = ccw ? { x: c.dir.y / l, y: -c.dir.x / l } : { x: -c.dir.y / l, y: c.dir.x / l };
  const side: Side = Math.abs(n.x) >= Math.abs(n.y) ? (n.x > 0 ? 'right' : 'left') : n.y > 0 ? 'top' : 'bottom';
  return { far: { x: c.at.x + n.x * (r + 0.6), y: c.at.y + n.y * (r + 0.6) }, side };
}

/** Area centroid of a closed loop. */
export function centroid(loop: P2[]): P2 {
  if (!loop.length) return { x: 0, y: 0 };
  let a = 0,
    x = 0,
    y = 0;
  for (let i = 0; i < loop.length; i++) {
    const p = loop[i]!,
      q = loop[(i + 1) % loop.length]!;
    const c = p.x * q.y - q.x * p.y;
    a += c;
    x += (p.x + q.x) * c;
    y += (p.y + q.y) * c;
  }
  return Math.abs(a) < 1e-9 ? loop[0]! : { x: x / (3 * a), y: y / (3 * a) };
}

/** Point in polygon, by crossing parity. */
export function inside(p: P2, poly: P2[]): boolean {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]!,
      b = poly[j]!;
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) c = !c;
  }
  return c;
}

/** How far along p + t·d (t > minT, below max) the ray first crosses the loop; Infinity if it doesn't. */
function rayHit(p: P2, d: P2, loop: P2[], max: number, minT = 0.5): number {
  let best = Infinity;
  for (let i = 1; i < loop.length; i++) {
    const a = loop[i - 1]!,
      b = loop[i]!;
    const ex = b.x - a.x,
      ey = b.y - a.y;
    const den = d.x * ey - d.y * ex;
    if (Math.abs(den) < 1e-12) continue;
    const t = ((a.x - p.x) * ey - (a.y - p.y) * ex) / den;
    const u = ((a.x - p.x) * d.y - (a.y - p.y) * d.x) / den;
    if (t > minT && t < Math.min(max, best) && u >= 0 && u <= 1) best = t;
  }
  return best;
}

/** Unit normal away from the part, from the spot's far point. */
const awayFrom = (c: Spot): P2 => {
  const n = { x: c.out.far.x - c.at.x, y: c.out.far.y - c.at.y };
  const l = Math.hypot(n.x, n.y) || 1;
  return { x: n.x / l, y: n.y / l };
};

/**
 * A tool gets at the tab: lines from it, square to the edge and up to 40° either way, leave the part's hull without
 * crossing the part again. A notch's floor or a slot between a hook and the body fails; a free edge that is set back
 * passes.
 */
export function reachable(c: Spot, loop: P2[], hull: P2[]): boolean {
  const n = awayFrom(c);
  return kReachFan.every(a => {
    const d = { x: n.x * Math.cos(a) - n.y * Math.sin(a), y: n.x * Math.sin(a) + n.y * Math.cos(a) };
    // How far until the line is out of the hull.
    let far = 2;
    while (far < 1000 && inside({ x: c.at.x + d.x * far, y: c.at.y + d.y * far }, hull)) far += 2;
    return rayHit(c.at, d, loop, far) === Infinity;
  });
}

type LoopGuide = {
  open: P2[];
  from: number[];
  length: number;
  isCorner: boolean[];
  ccw: boolean;
};

const loopGuideCache = new WeakMap<P2[], LoopGuide | null>();

function getLoopGuide(loop: P2[]): LoopGuide | null {
  const cached = loopGuideCache.get(loop);
  if (cached !== undefined) return cached;
  if (loop.length < 3) {
    loopGuideCache.set(loop, null);
    return null;
  }
  const closed = Math.hypot(loop[0]!.x - loop[loop.length - 1]!.x, loop[0]!.y - loop[loop.length - 1]!.y) < 1e-6;
  const raw = closed ? loop.slice(0, -1) : loop;
  const open = raw.filter((p, i) => Math.hypot(p.x - raw.at(i - 1)!.x, p.y - raw.at(i - 1)!.y) > 1e-6);
  const n = open.length;
  if (n < 3) {
    loopGuideCache.set(loop, null);
    return null;
  }
  const from = [0];
  let area2 = 0;
  for (let i = 1; i <= n; i++) {
    const a = open[i - 1]!,
      b = open[i % n]!;
    from.push(from[i - 1]! + Math.hypot(b.x - a.x, b.y - a.y));
    area2 += a.x * b.y - b.x * a.y;
  }
  const length = from[n]!;
  const turn = open.map((p, i) => {
    const [a, b] = [open.at(i - 1)!, open[(i + 1) % n]!];
    const v = Math.atan2(b.y - p.y, b.x - p.x) - Math.atan2(p.y - a.y, p.x - a.x);
    return (Math.abs(Math.atan2(Math.sin(v), Math.cos(v))) * 180) / Math.PI;
  });
  const isCorner = open.map((_, i) => {
    if (turn[i]! > kCornerTurn) return true;
    let total = 0;
    for (let j = 0; j < n; j++) {
      const off = Math.abs(from[j]! - from[i]!);
      if (Math.min(off, length - off) > kCornerClear) continue;
      total += turn[j]!;
      if (total > kCurveTurn) return true;
    }
    return false;
  });
  const guide: LoopGuide = { open, from, length, isCorner, ccw: area2 > 0 };
  loopGuideCache.set(loop, guide);
  return guide;
}

/** Walk `offset` mm along `loop` from `at`; returns `undefined` if walking past a corner. */
function walkAlongLoop(guide: LoopGuide, at: P2, offset: number): { origin: P2; dir: P2 } | undefined {
  const { open, from, length, isCorner, ccw } = guide;
  const n = open.length;
  if (length <= 1e-6 || Math.abs(offset) >= length) return undefined;
  let bestS = 0,
    bestD = Infinity;
  for (let i = 0; i < n; i++) {
    const a = open[i]!,
      b = open[(i + 1) % n]!;
    const dx = b.x - a.x,
      dy = b.y - a.y,
      l2 = dx * dx + dy * dy;
    const t = l2 ? Math.min(1, Math.max(0, ((at.x - a.x) * dx + (at.y - a.y) * dy) / l2)) : 0;
    const d = Math.hypot(a.x + t * dx - at.x, a.y + t * dy - at.y);
    if (d < bestD) {
      bestD = d;
      bestS = from[i]! + t * Math.sqrt(l2);
    }
  }
  const dist = Math.abs(offset);
  if (offset > 0) {
    for (let j = 0; j < n; j++) {
      if (!isCorner[j]) continue;
      const ahead = (from[j]! - bestS + length) % length;
      if (ahead > 1e-4 && ahead <= dist + 1e-4) return undefined;
    }
  } else {
    for (let j = 0; j < n; j++) {
      if (!isCorner[j]) continue;
      const behind = (bestS - from[j]! + length) % length;
      if (behind > 1e-4 && behind <= dist + 1e-4) return undefined;
    }
  }
  const target = (((bestS + offset) % length) + length) % length;
  let seg = 0;
  while (seg < n - 1 && from[seg + 1]! < target) seg++;
  const a = open[seg]!,
    b = open[(seg + 1) % n]!;
  const segLen = from[seg + 1]! - from[seg]!;
  const t = segLen > 0 ? (target - from[seg]!) / segLen : 0;
  const dx = b.x - a.x,
    dy = b.y - a.y,
    l = Math.hypot(dx, dy) || 1;
  // Inward normal: left of a counterclockwise loop, right of a clockwise one.
  const dir = ccw ? { x: -dy / l, y: dx / l } : { x: dy / l, y: -dx / l };
  return { origin: { x: a.x + t * dx, y: a.y + t * dy }, dir };
}

/**
 * The part's width behind the tab, mm: straight across to its other side, path to path less the bit both sides; the
 * least of the tab's middle and `kWidthBand` mm either side along the edge, so a tab by the root of a finger counts
 * as on it.
 */
export function widthBehind(c: Spot, loop: P2[], r: number, holes: { loop: P2[]; r: number }[] = []): number {
  const n = awayFrom(c);
  const centerDir = { x: -n.x, y: -n.y };
  const guide = getLoopGuide(loop);
  const l = Math.hypot(c.dir.x, c.dir.y) || 1;
  return Math.min(
    ...[-kWidthBand, 0, kWidthBand].map(o => {
      const sample =
        o === 0
          ? { origin: c.at, dir: centerDir }
          : guide
            ? walkAlongLoop(guide, c.at, o)
            : { origin: { x: c.at.x + (c.dir.x / l) * o, y: c.at.y + (c.dir.y / l) * o }, dir: centerDir };
      if (!sample) return Infinity;
      return Math.min(
        rayHit(sample.origin, sample.dir, loop, 1e5) - 2 * r,
        ...holes.map(h => rayHit(sample.origin, sample.dir, h.loop, 1e5, 1e-6) - r - h.r)
      );
    })
  );
}

/** Convex hull, counterclockwise (monotone chain). */
export function convexHull(points: P2[]): P2[] {
  const pts = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  if (pts.length < 3) return pts;
  const cross = (o: P2, a: P2, b: P2) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const half = (list: P2[]) => {
    const h: P2[] = [];
    for (const p of list) {
      while (h.length >= 2 && cross(h[h.length - 2]!, h[h.length - 1]!, p) <= 0) h.pop();
      h.push(p);
    }
    return h.slice(0, -1);
  };
  return [...half(pts), ...half([...pts].reverse())];
}

/** Group consecutive collinear segments (within 2° of the run's first) along a path. */
function straightRuns(loop: P2[]): { a: P2; dir: P2; length: number }[] {
  const segs: { a: P2; b: P2; len: number; ang: number }[] = [];
  for (let i = 1; i < loop.length; i++) {
    const a = loop[i - 1]!,
      b = loop[i]!;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len > 1e-6) segs.push({ a, b, len, ang: Math.atan2(b.y - a.y, b.x - a.x) });
  }
  const runs: (typeof segs)[] = [];
  for (const s of segs) {
    const run = runs.at(-1);
    // Against the run's first segment, not the previous one: a finely tessellated curve turns little per step.
    const first = run?.[0];
    const turn = first ? Math.abs(Math.atan2(Math.sin(s.ang - first.ang), Math.cos(s.ang - first.ang))) : Infinity;
    if (run && turn < (2 * Math.PI) / 180) run.push(s);
    else runs.push([s]);
  }
  return runs.map(run => {
    const length = run.reduce((t, s) => t + s.len, 0);
    const a = run[0]!.a,
      b = run.at(-1)!.b;
    return { a, dir: { x: (b.x - a.x) / length, y: (b.y - a.y) / length }, length };
  });
}

/**
 * Tab spots on a closed path: every 3 mm along its straight runs (segments within 2° of the run's first), at least `room`/2
 * + 1 mm (and `clear`) from a run's ends, so the tab and the bit's turn stay off notches, curves and corners.
 */
export function candidates(loop: P2[], room: number, clear = 0): { at: P2; dir: P2 }[] {
  const out: { at: P2; dir: P2 }[] = [];
  for (const { a, dir, length } of straightRuns(loop)) {
    // The tab and the bit's width beside it, plus 1 mm, all on the straight.
    const margin = Math.max(room / 2 + 1, clear);
    if (length < 2 * margin) continue;
    for (let d = margin; d <= length - margin + 1e-6; d += 3) out.push({ at: { x: a.x + dir.x * d, y: a.y + dir.y * d }, dir });
  }
  return out;
}

/** Fallback spots along shorter straight flats (including the run's midpoint and far end) when primary spots fall short. */
export function shortFlatCandidates(loop: P2[], minFlat: number, roomMargin = minFlat): { at: P2; dir: P2 }[] {
  const out: { at: P2; dir: P2 }[] = [];
  for (const { a, dir, length } of straightRuns(loop)) {
    if (length < minFlat) continue;
    const margin = Math.min(length / 2, roomMargin / 2);
    const ds: number[] = [];
    for (let d = margin; d <= length - margin + 1e-6; d += 3) ds.push(d);
    for (const extra of [length / 2, length - margin])
      if (extra >= margin - 1e-6 && extra <= length - margin + 1e-6 && ds.every(v => Math.abs(v - extra) > 1e-3)) ds.push(extra);
    ds.sort((x, y) => x - y);
    for (const d of ds) out.push({ at: { x: a.x + dir.x * d, y: a.y + dir.y * d }, dir });
  }
  return out;
}

/**
 * Tab spots on the gentle curves of a closed path, every 3 mm: where it turns little and has no corner for `clear` mm
 * either side (or the tab and the bit's turn, if that's more). `dir` is the chord across the tab.
 */
export function curvedSpots(path: P2[], room: number, clear = 0): { at: P2; dir: P2 }[] {
  if (path.length < 3) return [];
  const closed = Math.hypot(path[0]!.x - path[path.length - 1]!.x, path[0]!.y - path[path.length - 1]!.y) < 1e-6;
  const open = closed ? path.slice(0, -1) : path;
  const loop = open.filter((p, i) => Math.hypot(p.x - open.at(i - 1)!.x, p.y - open.at(i - 1)!.y) > 1e-6);
  const n = loop.length;
  if (n < 3) return [];
  const from = [0];
  for (let i = 1; i <= n; i++) from.push(from[i - 1]! + Math.hypot(loop[i % n]!.x - loop[i - 1]!.x, loop[i % n]!.y - loop[i - 1]!.y));
  const length = from[n]!;
  const turn = loop.map((p, i) => {
    const [a, b] = [loop.at(i - 1)!, loop[(i + 1) % n]!];
    const v = Math.atan2(b.y - p.y, b.x - p.x) - Math.atan2(p.y - a.y, p.x - a.x);
    return (Math.abs(Math.atan2(Math.sin(v), Math.cos(v))) * 180) / Math.PI;
  });
  const pointAt = (d: number): P2 => {
    const w = ((d % length) + length) % length;
    let i = 0;
    while (i < n - 1 && from[i + 1]! < w) i++;
    const a = loop[i]!,
      b = loop[(i + 1) % n]!;
    const t = (w - from[i]!) / (from[i + 1]! - from[i]!);
    return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
  };
  const half = room / 2 + 1;
  const margin = Math.max(half, clear);
  if (length < 4 * margin) return [];
  const out: { at: P2; dir: P2 }[] = [];
  for (let d = 0; d < length; d += 3) {
    let total = 0;
    let fine = true;
    for (let i = 0; i < n && fine; i++) {
      const off = Math.abs(from[i]! - d);
      if (Math.min(off, length - off) > margin) continue;
      const ti = turn[i]!;
      total += ti;
      fine = ti <= kCornerTurn && total <= kCurveTurn;
    }
    if (!fine) continue;
    const [a, b] = [pointAt(d - half), pointAt(d + half)];
    out.push({ at: pointAt(d), dir: { x: b.x - a.x, y: b.y - a.y } });
  }
  return out;
}
