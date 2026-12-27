import { describe, expect, it } from 'vitest';
import { extractCurvedMeasurementEdges } from './curvedMeasurementEdge';
import type { ModelEdge } from './edgePick';
import type { MeasureVec3 } from './measureGeometry';

function circleSegments(cx: number, cy: number, z: number, r: number, count: number, startAngle = 0, endAngle = Math.PI * 2): ModelEdge[] {
  const closed = Math.abs(endAngle - startAngle - Math.PI * 2) < 1e-9;
  const pts: MeasureVec3[] = [];
  for (let i = 0; i <= count; i++) {
    const a = startAngle + ((endAngle - startAngle) * i) / count;
    pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a), z]);
  }
  return Array.from({ length: count }, (_, i) => ({ a: pts[i]!, b: pts[closed && i + 1 === count ? 0 : i + 1]! }));
}

describe('curved measurement edge extraction', () => {
  it('extracts closed circular loops canonically with repeated closing vertex', () => {
    const segs = circleSegments(30, 20, 18, 6.25, 32);
    const reversed = [...segs].reverse().map(({ a, b }) => ({ a: b, b: a }));
    const first = extractCurvedMeasurementEdges(segs, [0, 0, 1]);
    const second = extractCurvedMeasurementEdges(reversed, [0, 0, -1]);
    expect(first.straightSegments).toEqual([]);
    expect(first.arcs).toHaveLength(1);
    const arc = first.arcs[0]!;
    expect(arc.arc.closed).toBe(true);
    expect(arc.arc.radius).toBeCloseTo(6.25, 6);
    expect(arc.arc.length).toBeCloseTo(Math.PI * 12.5, 5);
    expect(arc.arc.sweepDeg).toBeUndefined();
    expect(arc.arc.center[0]).toBeCloseTo(30, 6);
    expect(arc.arc.center[1]).toBeCloseTo(20, 6);
    expect(arc.arc.center[2]).toBeCloseTo(18, 6);
    expect(arc.arc.axis).toEqual([0, 0, 1]);
    expect(arc.points[0]).toEqual(arc.points[arc.points.length - 1]);
    expect(arc.points).toHaveLength(33);
    expect(Math.hypot(arc.a[0] - arc.b[0], arc.a[1] - arc.b[1], arc.a[2] - arc.b[2])).toBeCloseTo(12.5, 6);
    const canonical = ({ a, b, points, arc }: (typeof first.arcs)[0]) => ({ a, b, points, arc });
    expect(JSON.stringify(canonical(second.arcs[0]!))).toBe(JSON.stringify(canonical(arc)));
  });

  it('splits tangent straight sides from open fillet arcs by chord jump and endpoint outlier pruning', () => {
    // 60 x 40 plate with an R=10 quarter-circle fillet at top-right, plus a short tangent straight stub (<= 2.5x chord).
    const r = 10;
    const fillet = circleSegments(50, 30, 0, r, 16, 0, Math.PI / 2); // chord ~ 0.98mm
    const longBottom: ModelEdge = { a: [0, 0, 0], b: [60, 0, 0] };
    const shortRightStub: ModelEdge = { a: [60, 28, 0], b: [60, 30, 0] }; // 2.0mm <= 2.5 * 0.98mm, tangent (~2.8° turn)
    const rightSide: ModelEdge = { a: [60, 0, 0], b: [60, 28, 0] };
    const longTop: ModelEdge = { a: [50, 40, 0], b: [0, 40, 0] }; // 50mm > 2.5 * 0.98mm
    const leftSide: ModelEdge = { a: [0, 40, 0], b: [0, 0, 0] };
    const result = extractCurvedMeasurementEdges([longBottom, rightSide, shortRightStub, ...fillet, longTop, leftSide], [0, 0, 1]);
    expect(result.arcs).toHaveLength(1);
    const arc = result.arcs[0]!;
    expect(arc.arc.closed).toBe(false);
    expect(arc.arc.radius).toBeCloseTo(r, 5);
    expect(arc.arc.sweepDeg).toBeCloseTo(90, 4);
    expect(arc.arc.length).toBeCloseTo((Math.PI * r) / 2, 5);
    expect(arc.a).toEqual([50, 40, 0]);
    expect(arc.b).toEqual([60, 30, 0]);
    expect(result.straightSegments).toHaveLength(5);
    expect(result.straightSegments).toContainEqual(shortRightStub);
    expect(result.straightSegments).toContainEqual(longTop);
  });

  it('rejects ellipses, splines, noisy polygons, and 12-gons so they stay straight chords', () => {
    // Ellipse (a=20, b=12)
    const ellipse = Array.from({ length: 32 }, (_, i): ModelEdge => {
      const a0 = (i / 32) * Math.PI * 2,
        a1 = ((i + 1) / 32) * Math.PI * 2;
      return { a: [20 * Math.cos(a0), 12 * Math.sin(a0), 0], b: [20 * Math.cos(a1), 12 * Math.sin(a1), 0] };
    });
    expect(extractCurvedMeasurementEdges(ellipse, [0, 0, 1]).arcs).toEqual([]);
    expect(extractCurvedMeasurementEdges(ellipse, [0, 0, 1]).straightSegments).toHaveLength(32);

    // Open cubic spline
    const splinePts: MeasureVec3[] = Array.from({ length: 12 }, (_, i) => {
      const t = i / 11;
      return [t * 30, 15 * Math.sin(t * Math.PI) + 4 * t * t, 0];
    });
    const spline = Array.from({ length: splinePts.length - 1 }, (_, i): ModelEdge => ({ a: splinePts[i]!, b: splinePts[i + 1]! }));
    expect(extractCurvedMeasurementEdges(spline, [0, 0, 1]).arcs).toEqual([]);

    // Noisy circle polygon (2% radial jitter)
    const noisy = Array.from({ length: 24 }, (_, i): ModelEdge => {
      const a0 = (i / 24) * Math.PI * 2,
        a1 = ((i + 1) / 24) * Math.PI * 2;
      const r0 = 10 * (1 + (i % 2 === 0 ? 0.02 : -0.02)),
        r1 = 10 * (1 + ((i + 1) % 2 === 0 ? 0.02 : -0.02));
      return { a: [r0 * Math.cos(a0), r0 * Math.sin(a0), 0], b: [r1 * Math.cos(a1), r1 * Math.sin(a1), 0] };
    });
    expect(extractCurvedMeasurementEdges(noisy, [0, 0, 1]).arcs).toEqual([]);

    // Regular 12-gon (30° corners)
    const dodecagon = circleSegments(0, 0, 0, 10, 12);
    expect(extractCurvedMeasurementEdges(dodecagon, [0, 0, 1]).arcs).toEqual([]);
  });

  it('handles arcs and circles on rotated 3D planes', () => {
    const rawNormal: MeasureVec3 = [1, 2, 2];
    const len = Math.hypot(...rawNormal);
    const n: MeasureVec3 = [rawNormal[0] / len, rawNormal[1] / len, rawNormal[2] / len];
    const uLen = Math.hypot(n[2], 0, -n[0]);
    const u: MeasureVec3 = [n[2] / uLen, 0, -n[0] / uLen];
    const v: MeasureVec3 = [n[1] * u[2] - n[2] * u[1], n[2] * u[0] - n[0] * u[2], n[0] * u[1] - n[1] * u[0]];
    const center: MeasureVec3 = [15, -10, 25];
    const r = 8;
    const pts = Array.from({ length: 24 }, (_, i): MeasureVec3 => {
      const a = (i / 24) * Math.PI * 2;
      return [0, 1, 2].map(k => center[k]! + r * Math.cos(a) * u[k]! + r * Math.sin(a) * v[k]!) as MeasureVec3;
    });
    const segs: ModelEdge[] = pts.map((p, i) => ({ a: p, b: pts[(i + 1) % pts.length]! }));
    const result = extractCurvedMeasurementEdges(segs, n);
    expect(result.arcs).toHaveLength(1);
    const arc = result.arcs[0]!.arc;
    expect(arc.radius).toBeCloseTo(8, 5);
    expect(arc.center[0]).toBeCloseTo(15, 5);
    expect(arc.center[1]).toBeCloseTo(-10, 5);
    expect(arc.center[2]).toBeCloseTo(25, 5);
    expect(Math.abs(arc.axis[0] * n[0] + arc.axis[1] * n[1] + arc.axis[2] * n[2])).toBeCloseTo(1, 6);
  });
});
