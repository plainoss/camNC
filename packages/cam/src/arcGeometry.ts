/** Shared RS-274NGC G2/G3 arc geometry resolver for I/J/K center offsets and R-radius arcs. */

export interface ArcCenterResolution {
  /** Signed offset from arc start to arc center in plane axes `(cu_rel, cv_rel)` (same units as `du`, `dv`, `r`). */
  centerU: number;
  centerV: number;
  radius: number;
  /** Initial angle around center (`atan2(-centerV, -centerU)`), radians. */
  beginAngle: number;
  /** Signed sweep angle in radians (`<= 0` for `G2` CW, `>= 0` for `G3` CCW). */
  sweep: number;
}

export type ArcResolutionError = 'mixed-ijk-and-r' | 'invalid-radius' | 'unreachable-endpoint' | 'zero-chord-r-arc';

export type ArcResolutionResult = { ok: true; arc: ArcCenterResolution } | { ok: false; reason: ArcResolutionError };

export interface ResolveArcInput {
  motion: 2 | 3;
  du: number;
  dv: number;
  hasIJK: boolean;
  centerUOffset?: number;
  centerVOffset?: number;
  radiusWord?: number;
}

function wrapSweep(motion: 2 | 3, centerU: number, centerV: number, du: number, dv: number): { beginAngle: number; sweep: number } {
  const beginAngle = Math.atan2(-centerV, -centerU);
  let sweep = Math.atan2(dv - centerV, du - centerU) - beginAngle;
  if (motion === 2) {
    while (sweep >= -1e-9) sweep -= 2 * Math.PI;
  } else {
    while (sweep <= 1e-9) sweep += 2 * Math.PI;
  }
  return { beginAngle, sweep };
}

export function resolveArcGeometry(input: ResolveArcInput): ArcResolutionResult {
  const { motion, du, dv, hasIJK, centerUOffset, centerVOffset, radiusWord } = input;

  if (radiusWord !== undefined && hasIJK) {
    return { ok: false, reason: 'mixed-ijk-and-r' };
  }

  if (radiusWord !== undefined) {
    if (!Number.isFinite(radiusWord) || radiusWord === 0) {
      return { ok: false, reason: 'invalid-radius' };
    }
    if (!Number.isFinite(du) || !Number.isFinite(dv)) {
      return { ok: false, reason: 'unreachable-endpoint' };
    }
    const rAbs = Math.abs(radiusWord);
    const d = Math.hypot(du, dv);
    if (d <= 1e-6) {
      return { ok: false, reason: 'zero-chord-r-arc' };
    }
    if (d > 2 * rAbs) {
      const over = d - 2 * rAbs;
      if (over > 0.005 && (over > 0.5 || over > 0.001 * rAbs)) {
        return { ok: false, reason: 'unreachable-endpoint' };
      }
    }
    const effectiveR = Math.max(rAbs, d / 2);
    const h = Math.sqrt(Math.max(0, effectiveR * effectiveR - 0.25 * d * d)) / d;
    const sign = (motion === 2 ? 1 : -1) * (radiusWord > 0 ? 1 : -1);
    const centerU = du / 2 + sign * h * dv;
    const centerV = dv / 2 - sign * h * du;
    const { beginAngle, sweep } = wrapSweep(motion, centerU, centerV, du, dv);
    return {
      ok: true,
      arc: {
        centerU,
        centerV,
        radius: effectiveR,
        beginAngle,
        sweep,
      },
    };
  }

  const centerU = centerUOffset ?? 0;
  const centerV = centerVOffset ?? 0;
  const radius = Math.hypot(centerU, centerV);
  if (!Number.isFinite(radius) || radius <= 0) {
    return { ok: false, reason: 'invalid-radius' };
  }
  const endDist = Math.hypot(du - centerU, dv - centerV);
  const radiusError = Math.abs(endDist - radius);
  if (!Number.isFinite(radiusError) || (radiusError > 0.005 && (radiusError > 0.5 || radiusError > 0.001 * radius))) {
    return { ok: false, reason: 'unreachable-endpoint' };
  }
  const { beginAngle, sweep } = wrapSweep(motion, centerU, centerV, du, dv);
  return {
    ok: true,
    arc: {
      centerU,
      centerV,
      radius,
      beginAngle,
      sweep,
    },
  };
}
