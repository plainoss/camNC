import { describe, expect, it } from 'vitest';
import { resolveArcGeometry } from './arcGeometry';

describe('resolveArcGeometry', () => {
  it('resolves minor (R > 0) and major (R < 0) quarter-circle arcs for G2 and G3', () => {
    const g2Minor = resolveArcGeometry({ motion: 2, du: 10, dv: 10, hasIJK: false, radiusWord: 10 });
    expect(g2Minor.ok).toBe(true);
    if (g2Minor.ok) {
      expect(g2Minor.arc.centerU).toBeCloseTo(10, 12);
      expect(g2Minor.arc.centerV).toBeCloseTo(0, 12);
      expect(g2Minor.arc.radius).toBe(10);
      expect(Math.cos(g2Minor.arc.beginAngle)).toBeCloseTo(-1, 12);
      expect(Math.sin(g2Minor.arc.beginAngle)).toBeCloseTo(0, 12);
      expect(g2Minor.arc.sweep).toBeCloseTo(-Math.PI / 2, 12);
    }

    const g2Major = resolveArcGeometry({ motion: 2, du: 10, dv: 10, hasIJK: false, radiusWord: -10 });
    expect(g2Major.ok).toBe(true);
    if (g2Major.ok) {
      expect(g2Major.arc.centerU).toBeCloseTo(0, 12);
      expect(g2Major.arc.centerV).toBeCloseTo(10, 12);
      expect(g2Major.arc.radius).toBe(10);
      expect(g2Major.arc.sweep).toBeCloseTo((-3 * Math.PI) / 2, 12);
    }

    const g3Minor = resolveArcGeometry({ motion: 3, du: 10, dv: 10, hasIJK: false, radiusWord: 10 });
    expect(g3Minor.ok).toBe(true);
    if (g3Minor.ok) {
      expect(g3Minor.arc.centerU).toBeCloseTo(0, 12);
      expect(g3Minor.arc.centerV).toBeCloseTo(10, 12);
      expect(g3Minor.arc.sweep).toBeCloseTo(Math.PI / 2, 12);
    }

    const g3Major = resolveArcGeometry({ motion: 3, du: 10, dv: 10, hasIJK: false, radiusWord: -10 });
    expect(g3Major.ok).toBe(true);
    if (g3Major.ok) {
      expect(g3Major.arc.centerU).toBeCloseTo(10, 12);
      expect(g3Major.arc.centerV).toBeCloseTo(0, 12);
      expect(g3Major.arc.sweep).toBeCloseTo((3 * Math.PI) / 2, 12);
    }
  });

  it('produces exact +-PI sweeps for 180-degree semicircles regardless of -0 and R sign', () => {
    for (const [du, dv] of [
      [20, 0],
      [-20, 0],
      [0, 20],
      [0, -20],
      [12, 16],
    ] as const) {
      for (const radiusWord of [10, -10]) {
        const cw = resolveArcGeometry({ motion: 2, du, dv, hasIJK: false, radiusWord });
        expect(cw.ok).toBe(true);
        if (cw.ok) {
          expect(cw.arc.sweep).toBeCloseTo(-Math.PI, 12);
          expect(cw.arc.sweep).toBeLessThan(0);
        }

        const ccw = resolveArcGeometry({ motion: 3, du, dv, hasIJK: false, radiusWord });
        expect(ccw.ok).toBe(true);
        if (ccw.ok) {
          expect(ccw.arc.sweep).toBeCloseTo(Math.PI, 12);
          expect(ccw.arc.sweep).toBeGreaterThan(0);
        }
      }
    }
  });

  it('matches equivalent I/J/K center specifications differentially across angles and directions', () => {
    const cases = [
      { motion: 2 as const, r: 15, startAngle: 0.2, deltaAngle: -0.9 },
      { motion: 2 as const, r: 15, startAngle: 1.1, deltaAngle: -4.2 },
      { motion: 3 as const, r: 12, startAngle: -2.4, deltaAngle: 1.3 },
      { motion: 3 as const, r: 12, startAngle: 2.7, deltaAngle: 4.5 },
    ];
    for (const { motion, r, startAngle, deltaAngle } of cases) {
      const cu = -r * Math.cos(startAngle);
      const cv = -r * Math.sin(startAngle);
      const du = cu + r * Math.cos(startAngle + deltaAngle);
      const dv = cv + r * Math.sin(startAngle + deltaAngle);
      const rWord = Math.abs(deltaAngle) > Math.PI ? -r : r;

      const byIjk = resolveArcGeometry({
        motion,
        du,
        dv,
        hasIJK: true,
        centerUOffset: cu,
        centerVOffset: cv,
      });
      const byR = resolveArcGeometry({
        motion,
        du,
        dv,
        hasIJK: false,
        radiusWord: rWord,
      });
      expect(byIjk.ok).toBe(true);
      expect(byR.ok).toBe(true);
      if (byIjk.ok && byR.ok) {
        expect(byR.arc.centerU).toBeCloseTo(byIjk.arc.centerU, 10);
        expect(byR.arc.centerV).toBeCloseTo(byIjk.arc.centerV, 10);
        expect(byR.arc.radius).toBeCloseTo(byIjk.arc.radius, 10);
        expect(byR.arc.sweep).toBeCloseTo(byIjk.arc.sweep, 10);
      }
    }
  });

  it('handles full-circle I/J/K arcs including centers on +U where beginAngle is -PI', () => {
    const cw = resolveArcGeometry({ motion: 2, du: 0, dv: 0, hasIJK: true, centerUOffset: 10, centerVOffset: 0 });
    expect(cw.ok).toBe(true);
    if (cw.ok) {
      expect(cw.arc.radius).toBe(10);
      expect(cw.arc.sweep).toBeCloseTo(-2 * Math.PI, 12);
    }

    const ccw = resolveArcGeometry({ motion: 3, du: 0, dv: 0, hasIJK: true, centerUOffset: 10, centerVOffset: 0 });
    expect(ccw.ok).toBe(true);
    if (ccw.ok) {
      expect(ccw.arc.radius).toBe(10);
      expect(ccw.arc.sweep).toBeCloseTo(2 * Math.PI, 12);
    }
  });

  it('returns documented errors for mixed IJK+R, invalid radius, zero-chord R-arc, and unreachable endpoints', () => {
    expect(resolveArcGeometry({ motion: 2, du: 10, dv: 10, hasIJK: true, centerUOffset: 5, centerVOffset: 0, radiusWord: 10 })).toEqual({
      ok: false,
      reason: 'mixed-ijk-and-r',
    });

    for (const radiusWord of [0, -0, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(resolveArcGeometry({ motion: 2, du: 10, dv: 0, hasIJK: false, radiusWord })).toEqual({
        ok: false,
        reason: 'invalid-radius',
      });
    }
    expect(resolveArcGeometry({ motion: 2, du: 10, dv: 0, hasIJK: false, centerUOffset: 0, centerVOffset: 0 })).toEqual({
      ok: false,
      reason: 'invalid-radius',
    });

    expect(resolveArcGeometry({ motion: 2, du: 0, dv: 0, hasIJK: false, radiusWord: 10 })).toEqual({
      ok: false,
      reason: 'zero-chord-r-arc',
    });
    expect(resolveArcGeometry({ motion: 3, du: 5e-7, dv: 0, hasIJK: false, radiusWord: 10 })).toEqual({
      ok: false,
      reason: 'zero-chord-r-arc',
    });

    expect(resolveArcGeometry({ motion: 2, du: 30, dv: 0, hasIJK: false, radiusWord: 10 })).toEqual({
      ok: false,
      reason: 'unreachable-endpoint',
    });
    expect(resolveArcGeometry({ motion: 2, du: 15, dv: 0, hasIJK: true, centerUOffset: 10, centerVOffset: 0 })).toEqual({
      ok: false,
      reason: 'unreachable-endpoint',
    });
  });

  it('applies post-rounding slack consistently and returns effectiveR when chord slightly exceeds 2R', () => {
    const withinAbsSlack = resolveArcGeometry({ motion: 2, du: 20.001, dv: 0, hasIJK: false, radiusWord: 10 });
    expect(withinAbsSlack.ok).toBe(true);
    if (withinAbsSlack.ok) {
      expect(withinAbsSlack.arc.radius).toBeCloseTo(10.0005, 10);
      expect(withinAbsSlack.arc.centerU).toBeCloseTo(10.0005, 10);
      expect(withinAbsSlack.arc.centerV).toBeCloseTo(0, 10);
      expect(withinAbsSlack.arc.sweep).toBeCloseTo(-Math.PI, 12);
    }

    const withinRelSlack = resolveArcGeometry({ motion: 3, du: 2000.4, dv: 0, hasIJK: false, radiusWord: 1000 });
    expect(withinRelSlack.ok).toBe(true);
    if (withinRelSlack.ok) {
      expect(withinRelSlack.arc.radius).toBeCloseTo(1000.2, 10);
      expect(withinRelSlack.arc.sweep).toBeCloseTo(Math.PI, 12);
    }

    expect(resolveArcGeometry({ motion: 2, du: 200.2, dv: 0, hasIJK: false, radiusWord: 100 })).toEqual({
      ok: false,
      reason: 'unreachable-endpoint',
    });
    expect(resolveArcGeometry({ motion: 2, du: 2000.6, dv: 0, hasIJK: false, radiusWord: 1000 })).toEqual({
      ok: false,
      reason: 'unreachable-endpoint',
    });
  });
});
