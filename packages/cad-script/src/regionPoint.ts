import { pointInPolygon, regionInteriorPoint, type CadPoint } from '@wbcnc/cad';

/**
 * Returns a point strictly inside `points` and outside every hole in `holes`, or `null` if no interior exists.
 * Falls back from `regionInteriorPoint(points)` to horizontal scanlines so concentric rings/frames still get a valid point.
 */
export function regionPointInside(points: readonly CadPoint[], holes: readonly (readonly CadPoint[])[] = []): CadPoint | null {
  const outer = [...points];
  const inner = holes.map(hole => [...hole]);
  const inside = (candidate: CadPoint) => pointInPolygon(candidate, outer) && !inner.some(hole => pointInPolygon(candidate, hole));

  const direct = regionInteriorPoint(outer);
  if (direct && inside(direct)) return direct;
  if (points.length < 3) return null;

  const loops = [points, ...holes];
  const ys = [...new Set(loops.flatMap(loop => loop.map(p => p.y)))].sort((a, b) => a - b);
  if (ys.length < 2) return null;

  const scanYs: number[] = [];
  for (let i = 0; i + 1 < ys.length; i++) {
    const gap = ys[i + 1]! - ys[i]!;
    if (gap > 1e-7) scanYs.push((ys[i]! + ys[i + 1]!) / 2);
  }
  if (!scanYs.length) return null;

  let best: { point: CadPoint; span: number } | null = null;
  for (const y of scanYs) {
    const xs: number[] = [];
    for (const loop of loops) {
      for (let i = 0; i < loop.length; i++) {
        const a = loop[i]!;
        const b = loop[(i + 1) % loop.length]!;
        if ((a.y <= y && b.y > y) || (b.y <= y && a.y > y)) {
          const t = (y - a.y) / (b.y - a.y);
          xs.push(a.x + t * (b.x - a.x));
        }
      }
    }
    xs.sort((a, b) => a - b);
    for (let i = 0; i + 1 < xs.length; i++) {
      const span = xs[i + 1]! - xs[i]!;
      if (span <= 1e-6 || (best && span <= best.span)) continue;
      const candidate = { x: (xs[i]! + xs[i + 1]!) / 2, y };
      if (inside(candidate)) best = { point: candidate, span };
    }
  }
  return best?.point ?? null;
}
