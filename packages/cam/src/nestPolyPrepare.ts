import { areaD, EndType, FillRule, inflatePathsD, JoinType, unionD, type PathsD } from 'clipper2-ts';
import { PRECISION } from './geom';
import type { NestItem, NestOptions, Poly2D, RotationPolicy } from './nest';
import { freeCandidateAngles, POLICY_ANGLES } from './nestPolyAngles';
import { compilePoly, ensureCCW, rectPath, sameShape, sumAbsArea, toPathD, transformPaths, type CompiledPoly } from './nestPolyGeom';
import { simplifyLoop } from './simplifyLoop';

function normalizeAngleDeg(deg?: number, rotated?: boolean): number {
  if (deg === undefined || !Number.isFinite(deg)) return rotated ? 90 : 0;
  let a = ((deg % 360) + 360) % 360;
  const nearest = Math.round(a / 15) * 15;
  if (Math.abs(a - nearest) < 1e-6) a = nearest % 360;
  return Math.abs(a) < 1e-9 || Math.abs(a - 360) < 1e-9 ? 0 : a;
}

export interface PolyNestItem extends NestItem {
  /** Closed outer contours in part-local coordinates (mm), relative to [0..w, 0..h]. */
  outlines: Poly2D[];
  /** Closed inner cutouts / through-holes in part-local coordinates (mm). */
  holes?: Poly2D[];
  /** Per-item grain override; falls back to PolyNestOptions.rotation. */
  grain?: boolean;
  /** Explicit candidate angles (overrides rotation policy when provided). */
  anglesDeg?: readonly number[];
}

export interface PolyNestOptions extends NestOptions {
  /** Rotation policy for items without explicit anglesDeg. Default: 'grain'. */
  rotation?: RotationPolicy;
  /** Allow placing smaller parts inside parent through-holes. Default: true in nestPolygons; nestBoard gates on slug hold safety. */
  allowInHole?: boolean;
  /** Minimum clearance from hole walls when nesting inside a hole (defaults to gap). */
  inHoleGap?: number;
  /** Outward-conservative DP simplification tolerance (mm). Default: 0.15. */
  simplifyEps?: number;
}

export function candidateAngles(item: PolyNestItem, opts: PolyNestOptions): number[] {
  if (item.anglesDeg?.length) return [...new Set(item.anglesDeg.map(a => normalizeAngleDeg(a)))];
  const policy = opts.rotation ?? 'grain';
  if (policy === 'none') return [0];
  if (item.grain === true) return [0, 180];
  if (policy === 'free') return freeCandidateAngles(item.outlines);
  if (item.grain === false || (item.canRotate === true && opts.rotation === undefined)) {
    return [...POLICY_ANGLES.cardinal];
  }
  return [...POLICY_ANGLES[policy]];
}

export interface PreparedOri {
  angleDeg: number;
  box: { minX: number; minY: number; w: number; h: number };
  raw: CompiledPoly;
  dilated: CompiledPoly;
  rawLoops: PathsD;
  holesLocal: PathsD;
}

export interface PreparedItem {
  id: string;
  inputIndex: number;
  w: number;
  h: number;
  netArea: number;
  outerArea: number;
  concavityWaste: number;
  hasHoles: boolean;
  oris: PreparedOri[];
}

export function prepareItems(items: PolyNestItem[], opts: PolyNestOptions): PreparedItem[] {
  const eps = opts.simplifyEps ?? 0.15;
  const halfGap = opts.gap / 2;
  return items.map((item, inputIndex) => {
    let rawOuters = item.outlines
      .map(toPathD)
      .filter(p => p.length >= 3 && Math.abs(areaD(p)) > 1e-4)
      .map(ensureCCW);
    if (!rawOuters.length) rawOuters = [rectPath(0, 0, item.w, item.h)];
    if (rawOuters.length > 1) rawOuters = unionD(rawOuters, [], FillRule.NonZero, PRECISION);
    const rawHoles = (item.holes ?? [])
      .map(toPathD)
      .filter(p => p.length >= 3 && Math.abs(areaD(p)) > 1e-4)
      .map(ensureCCW);
    const outerArea = sumAbsArea(rawOuters);
    const netArea = Math.max(0, outerArea - sumAbsArea(rawHoles));
    let dropped = false;
    const simpOuters =
      eps > 0
        ? rawOuters.map(p => {
            if (p.length <= 40) return p;
            const s = ensureCCW(simplifyLoop(p, eps));
            if (s.length < p.length) dropped = true;
            return s;
          })
        : rawOuters;
    const effEps = dropped ? eps : 0;
    const safeArcTol = effEps > 0 ? Math.min(0.04, Math.max(0.005, effEps * 0.25)) : 0;
    const safeOuters =
      effEps > 0 ? inflatePathsD(simpOuters, effEps + safeArcTol, JoinType.Round, EndType.Polygon, 2, PRECISION, safeArcTol) : simpOuters;

    // Compensate outward radius by +arcTol so inscribed JoinType.Round chord sagitta never undercuts halfGap.
    const dilateBase = halfGap + effEps;
    const arcTol = dilateBase > 0 ? Math.min(0.12, Math.max(0.005, dilateBase * 0.04)) : 0;
    let dilatedOuters =
      dilateBase > 0 ? inflatePathsD(simpOuters, dilateBase + arcTol, JoinType.Round, EndType.Polygon, 2, PRECISION, arcTol) : simpOuters;
    if (dilatedOuters.some(p => p.length > 64)) {
      const tol = dilatedOuters.some(p => p.length > 100) ? 0.5 : 0.2;
      const arcTol2 = Math.min(0.05, tol * 0.2);
      dilatedOuters = inflatePathsD(
        dilatedOuters.map(p => (p.length > 64 ? ensureCCW(simplifyLoop(p, tol)) : p)),
        tol + arcTol2,
        JoinType.Round,
        EndType.Polygon,
        2,
        PRECISION,
        arcTol2
      );
    }

    const oris: PreparedOri[] = [];
    for (const angleDeg of candidateAngles(item, opts)) {
      const { paths: rawLoops, box } = transformPaths(safeOuters, item.w, item.h, angleDeg);
      const { paths: holesLocal } = transformPaths(rawHoles, item.w, item.h, angleDeg);
      if (
        oris.some(
          o =>
            Math.abs(o.box.w - box.w) < 1e-3 &&
            Math.abs(o.box.h - box.h) < 1e-3 &&
            sameShape(o.rawLoops, rawLoops) &&
            sameShape(o.holesLocal, holesLocal)
        )
      )
        continue;
      oris.push({
        angleDeg,
        box,
        raw: compilePoly(rawLoops),
        dilated: compilePoly(transformPaths(dilatedOuters, item.w, item.h, angleDeg).paths),
        rawLoops,
        holesLocal,
      });
    }
    return {
      id: item.id,
      inputIndex,
      w: item.w,
      h: item.h,
      netArea,
      outerArea,
      concavityWaste: Math.max(0, item.w * item.h - netArea),
      hasHoles: rawHoles.length > 0,
      oris,
    };
  });
}

export function polyNetArea(outlines: Poly2D[], holes: Poly2D[] = []): number {
  return Math.max(
    0,
    sumAbsArea(outlines.map(toPathD).filter(p => p.length >= 3)) - sumAbsArea(holes.map(toPathD).filter(p => p.length >= 3))
  );
}
