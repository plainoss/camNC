import { difference, intersect, polyArea, type PathsD, type Pt, type Vec3 } from './geom';
import {
  buildLoopBoxes,
  capsuleInsideRegion,
  capsuleInterval,
  finitePoint,
  hasUncoveredWitness,
  materialEnvelope,
  pocketInterior,
  positiveRadius,
  sweptCapsule,
} from './stockGeometry';
import {
  filterSweepsByBox,
  filterSweepsByBoxes,
  pathsBBox,
  pathsBoxes,
  sampleCoveragePoints,
  selectCoveringSweeps,
  StockSweepIndex,
} from './stockIndex';
import {
  kEpsilon,
  kGridGuard,
  type Box2D,
  type CuttingTransitionCertificate,
  type Interval,
  type LinkCertificate,
  type LoopBox,
  type MoveEngagement,
  type OpeningGeometry,
  type PocketTransitionPolicy,
  type StockOptions,
  type Sweep,
} from './stockTypes';

export { sweptCapsule } from './stockGeometry';
export type {
  CuttingTransitionCertificate,
  LinkCertificate,
  MoveEngagement,
  PocketTransitionPolicy,
  StockOptions,
} from './stockTypes';

/** Conservative 2.5D removal history; it tracks stock, not fixtures, shanks or machine travel. */
export class StockModel {
  readonly stockTop: number;
  readonly tolerance: number;
  readonly pathTolerance: number;
  readonly endpointTolerance: number;
  readonly verticalTolerance: number;
  private readonly footprint?: PathsD;
  private readonly footprintBox?: Box2D;
  private readonly footprintBoxes?: LoopBox[];
  private readonly sweeps: Sweep[] = [];
  private readonly planes = new Map<number, PathsD>();
  /** Sweep indices by plan cell, so a link query looks at the sweeps near it rather than at every one. */
  private readonly index = new StockSweepIndex();

  constructor(options: StockOptions) {
    this.stockTop = options.stockTop;
    this.tolerance = options.tolerance ?? 0.01;
    this.pathTolerance = options.pathTolerance ?? 0;
    this.endpointTolerance = options.endpointTolerance ?? this.pathTolerance;
    this.verticalTolerance = options.verticalTolerance ?? this.pathTolerance;
    if (
      !Number.isFinite(this.stockTop) ||
      !Number.isFinite(this.tolerance) ||
      this.tolerance <= 0 ||
      !Number.isFinite(this.pathTolerance) ||
      this.pathTolerance < 0 ||
      !Number.isFinite(this.endpointTolerance) ||
      this.endpointTolerance < 0 ||
      !Number.isFinite(this.verticalTolerance) ||
      this.verticalTolerance < 0
    )
      throw new Error('Invalid stock model options');
    const footprint = options.footprint?.map(path =>
      path.map(point => {
        if (!Number.isFinite(point.x + point.y)) throw new Error('Stock footprint requires finite points');
        return { ...point };
      })
    );
    if (footprint?.some(path => path.length < 3)) throw new Error('Stock footprint boundaries need at least three points');
    this.footprint = footprint ? materialEnvelope(footprint) : undefined;
    if (this.footprint) {
      this.footprintBoxes = buildLoopBoxes(this.footprint);
      let x0 = Infinity,
        y0 = Infinity,
        x1 = -Infinity,
        y1 = -Infinity;
      for (let i = 0; i < this.footprintBoxes.length; i++) {
        const b = this.footprintBoxes[i]!;
        if (b.x0 < x0) x0 = b.x0;
        if (b.y0 < y0) y0 = b.y0;
        if (b.x1 > x1) x1 = b.x1;
        if (b.y1 > y1) y1 = b.y1;
      }
      this.footprintBox = { x0, y0, x1, y1 };
    }
  }

  /** Call only for actual material-engaging motion, including an approach when it removes material. */
  recordPath(points: Vec3[], radius: number): void {
    positiveRadius(radius);
    for (let i = 0; i < points.length; i++) finitePoint(points[i]!);
    if (!points.length) return;
    const effective = radius - this.pathTolerance;
    if (effective <= 0) throw new Error('Path uncertainty is greater than the cutter radius');
    const vt = this.verticalTolerance,
      p0 = points[0]!;
    let fx = p0[0],
      fy = p0[1],
      fz = p0[2] + vt;
    if (points.length === 1) {
      this.sweeps.push({ fx, fy, fz, tx: fx, ty: fy, tz: fz, oz: p0[2], radius: effective, cutterRadius: radius });
    } else {
      for (let i = 1; i < points.length; i++) {
        const pi = points[i]!,
          tx = pi[0],
          ty = pi[1],
          oz = pi[2],
          tz = oz + vt;
        this.sweeps.push({ fx, fy, fz, tx, ty, tz, oz, radius: effective, cutterRadius: radius });
        fx = tx;
        fy = ty;
        fz = tz;
      }
    }
    this.planes.clear();
  }

  checkpoint(): number {
    return this.sweeps.length;
  }

  rollback(checkpoint: number): void {
    if (!Number.isInteger(checkpoint) || checkpoint < 0 || checkpoint > this.sweeps.length) throw new Error('Invalid stock checkpoint');
    this.sweeps.length = checkpoint;
    this.planes.clear();
    this.index.reset();
  }

  clearedAt(z: number): PathsD {
    if (!Number.isFinite(z)) throw new Error('Stock depth must be finite');
    let region = this.planes.get(z);
    if (!region) {
      region = this.index.removal(this.index.at(this.sweeps, z), this.tolerance);
      this.planes.set(z, region);
    }
    return region.map(path => path.map(point => ({ ...point })));
  }

  remainingAt(z: number, region: PathsD = this.footprint ?? []): PathsD {
    if (!region.length && !this.footprint) throw new Error('Remaining stock needs a bounded material region');
    return z >= this.stockTop ? [] : difference(region, this.clearedAt(z));
  }

  private queryMaterial(a: Pt, b: Pt, queryRadius: number): PathsD {
    const query = [sweptCapsule(a, b, queryRadius, this.tolerance, 'outer')];
    if (!this.footprint) return query;
    if (this.footprintBoxes && capsuleInsideRegion(a, b, queryRadius + this.tolerance + kGridGuard, this.footprintBoxes)) return query;
    return intersect(query, this.footprint);
  }

  private subtractSweeps(material: PathsD, candidates: Sweep[], a?: Pt, b?: Pt): PathsD {
    if (!candidates.length || !material.length) return material;
    const matBox = pathsBBox(material);
    if (!matBox) return material;
    const pad = Math.max(0.05, this.tolerance + 2 * kGridGuard);
    const overlapping = filterSweepsByBox(candidates, matBox, pad);
    if (!overlapping.length) return material;
    const kTopSweepLimit = 24;
    const subtractExact = (sweeps: Sweep[]): PathsD => {
      if (sweeps.length > 256) return difference(material, this.index.removal(sweeps, this.tolerance));
      const capsules = this.index.innerCapsules(sweeps, this.tolerance, 0);
      return capsules.length ? difference(material, capsules) : material;
    };
    if (overlapping.length <= kTopSweepLimit) return subtractExact(overlapping);
    const { picked: initial, used } = selectCoveringSweeps(
      overlapping,
      sampleCoveragePoints(material, a, b),
      kTopSweepLimit,
      this.tolerance
    );
    if (!initial.length) return subtractExact(overlapping);
    let active = initial;
    let rem = subtractExact(active);
    if (!rem.length) return [];
    let pool = filterSweepsByBoxes(overlapping, pathsBoxes(rem), pad, used);
    if (!pool.length) return rem;
    // Refine against the original `material` (never chaining differences onto `rem`) so sliver polygons stay drift-free.
    for (let round = 0; round < 2; round++) {
      if (active.length + pool.length <= 48) return subtractExact([...active, ...pool]);
      const { picked: extra, used: usedPool } = selectCoveringSweeps(pool, sampleCoveragePoints(rem), 24, this.tolerance);
      if (!extra.length) break;
      active = [...active, ...extra];
      rem = subtractExact(active);
      if (!rem.length) return [];
      const nextPool = filterSweepsByBoxes(pool, pathsBoxes(rem), pad, usedPool);
      if (!nextPool.length) return rem;
      pool = nextPool;
    }
    return subtractExact([...active, ...pool]);
  }

  certifyLink(from: Vec3, to: Vec3, radius: number): LinkCertificate {
    finitePoint(from);
    finitePoint(to);
    positiveRadius(radius);
    const depthPlane = Math.min(from[2], to[2]) - this.verticalTolerance;
    if (depthPlane >= this.stockTop) return { clear: true, reason: 'above-stock', depthPlane, unclearedArea: 0 };
    const a = { x: from[0], y: from[1] },
      b = { x: to[0], y: to[1] };
    const queryRadius = radius + this.pathTolerance;
    const candidates = this.index.at(this.sweeps, depthPlane, a, b, queryRadius);
    const intervals: Interval[] = [];
    for (let i = 0; i < candidates.length; i++) {
      const range = capsuleInterval(a, b, candidates[i]!, queryRadius);
      if (range !== undefined) intervals.push(range);
    }
    intervals.sort((u, v) => u[0] - v[0]);
    const parameterEpsilon = kEpsilon / Math.max(1, Math.hypot(b.x - a.x, b.y - a.y));
    let reached = 0;
    for (let i = 0; i < intervals.length; i++) {
      const [lo, hi] = intervals[i]!;
      if (lo > reached + parameterEpsilon) break;
      reached = Math.max(reached, hi);
      if (reached >= 1 - parameterEpsilon) return { clear: true, reason: 'previous-sweep', depthPlane, unclearedArea: 0 };
    }
    if (this.footprintBox) {
      const qx0 = (a.x < b.x ? a.x : b.x) - queryRadius,
        qx1 = (a.x > b.x ? a.x : b.x) + queryRadius;
      const qy0 = (a.y < b.y ? a.y : b.y) - queryRadius,
        qy1 = (a.y > b.y ? a.y : b.y) + queryRadius;
      if (qx1 < this.footprintBox.x0 || qx0 > this.footprintBox.x1 || qy1 < this.footprintBox.y0 || qy0 > this.footprintBox.y1)
        return { clear: true, reason: 'swept-region', depthPlane, unclearedArea: 0 };
    }
    if (candidates.length > 0 && hasUncoveredWitness(a, b, queryRadius, candidates, this.footprintBoxes)) {
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      return { clear: false, reason: 'uncleared', depthPlane, unclearedArea: 2 * queryRadius * len + Math.PI * queryRadius * queryRadius };
    }
    const material = this.queryMaterial(a, b, queryRadius);
    if (!material.length) return { clear: true, reason: 'swept-region', depthPlane, unclearedArea: 0 };
    const remaining = this.subtractSweeps(material, candidates, a, b);
    return {
      clear: remaining.length === 0,
      reason: remaining.length ? 'uncleared' : 'swept-region',
      depthPlane,
      unclearedArea: remaining.length ? Math.max(0, polyArea(remaining)) : 0,
    };
  }

  /** A material-engaging pocket stepover, anchored to the actual immediately preceding cutter pose. */
  certifyCuttingTransition(from: Vec3, to: Vec3, radius: number, policy: PocketTransitionPolicy): CuttingTransitionCertificate {
    let regionBoxes: LoopBox[] | undefined;
    let retainedBoxes: LoopBox[] | undefined;
    return this.checkCuttingTransition(
      from,
      to,
      radius,
      policy,
      () => (regionBoxes ??= buildLoopBoxes(policy.region)),
      () => (retainedBoxes ??= buildLoopBoxes(policy.retainedSolid!)),
      () => ({
        material: materialEnvelope(policy.retainedSolid!),
        interior: pocketInterior(policy.region),
      })
    );
  }

  /** Immutable policy snapshot for one synchronous traversal; every call still checks the current cutter pose. */
  prepareCuttingTransition(policy: PocketTransitionPolicy): (from: Vec3, to: Vec3, radius: number) => CuttingTransitionCertificate {
    const copy = (paths: PathsD) => paths.map(path => path.map(point => ({ ...point })));
    const snapshot: PocketTransitionPolicy = {
      ...policy,
      region: copy(policy.region),
      retainedSolid: policy.retainedSolid && copy(policy.retainedSolid),
    };
    let regionBoxes: LoopBox[] | undefined;
    let retainedBoxes: LoopBox[] | undefined;
    let opening: OpeningGeometry | undefined;
    return (from, to, radius) =>
      this.checkCuttingTransition(
        from,
        to,
        radius,
        snapshot,
        () => (regionBoxes ??= buildLoopBoxes(snapshot.region)),
        () => (retainedBoxes ??= buildLoopBoxes(snapshot.retainedSolid!)),
        () => (opening ??= { material: materialEnvelope(snapshot.retainedSolid!), interior: pocketInterior(snapshot.region) })
      );
  }

  private checkCuttingTransition(
    from: Vec3,
    to: Vec3,
    radius: number,
    policy: PocketTransitionPolicy,
    getRegionBoxes: () => LoopBox[],
    getRetainedBoxes: () => LoopBox[],
    openingGeometry: () => OpeningGeometry
  ): CuttingTransitionCertificate {
    finitePoint(from);
    finitePoint(to);
    positiveRadius(radius);
    if (
      !Number.isFinite(policy.maximumStepover) ||
      policy.maximumStepover <= 0 ||
      !Number.isFinite(policy.cutFeed) ||
      policy.cutFeed <= 0 ||
      !Number.isFinite(policy.transitionFeed) ||
      policy.transitionFeed <= 0
    )
      throw new Error('Pocket cutting transitions require positive finite limits');
    if (policy.maximumStepover > 2 * radius) throw new Error('Pocket cutting transition stepover exceeds the cutter diameter');
    const allowance = policy.wallAllowance ?? 0;
    if (!Number.isFinite(allowance) || allowance < 0) throw new Error('Pocket cutting transition allowance must be nonnegative and finite');
    // This certificate anchors the prior occupied disk and a straight bridge. Fitting uncertainty
    // still applies to swept-path clearance and frontier bounds, but need not displace pinned endpoints.
    const maximumImmersion = Math.hypot(to[0] - from[0], to[1] - from[1]) + 2 * this.endpointTolerance;
    const maximumFrontierWidth = 2 * (radius + this.pathTolerance);
    const feed = Math.min(policy.cutFeed, policy.transitionFeed, (policy.cutFeed * policy.maximumStepover) / maximumFrontierWidth);
    const result = (allowed: boolean, reason: CuttingTransitionCertificate['reason']): CuttingTransitionCertificate => ({
      allowed,
      reason,
      maximumImmersion,
      maximumFrontierWidth,
      feed,
    });
    const previous = this.sweeps.at(-1);
    if (!previous || previous.cutterRadius !== radius || previous.tx !== from[0] || previous.ty !== from[1] || previous.oz !== from[2])
      return result(false, 'pose-unproven');
    if (from[2] !== to[2]) return result(false, 'depth-change');
    if (maximumImmersion > policy.maximumStepover) return result(false, 'stepover-exceeded');
    const a = { x: from[0], y: from[1] },
      b = { x: to[0], y: to[1] };
    const clearanceRadius = radius + this.pathTolerance + allowance;
    const regionBoxes = getRegionBoxes();
    if (!capsuleInsideRegion(a, b, clearanceRadius, regionBoxes)) {
      if (!policy.retainedSolid || !capsuleInsideRegion(a, b, this.pathTolerance, regionBoxes)) return result(false, 'outside-pocket');
      // Exterior waste cannot help a cutter envelope wholly inside the part. Reject this closed-pocket
      // case before constructing the more expensive guarded polygon opening certificate.
      const retainedBoxes = getRetainedBoxes();
      if (capsuleInsideRegion(a, b, clearanceRadius, retainedBoxes)) return result(false, 'outside-pocket');
      // The center stays in the planned pocket component. Only its cutter envelope may extend into adjacent
      // removable waste; overlap with guarded part material must remain inside the strict pocket interior.
      // Resolve this short opening certificate more finely than a general removed-stock query; otherwise the
      // polygon's conservative circle envelope can consume the reserved rough-wall clearance at a mouth corner.
      const query = [sweptCapsule(a, b, clearanceRadius, Math.min(this.tolerance, kGridGuard / 2), 'outer')];
      const opening = openingGeometry();
      const retainedOverlap = difference(intersect(query, opening.material), opening.interior);
      if (retainedOverlap.length) return result(false, 'outside-pocket');
    }
    return result(true, 'bounded-cut');
  }

  measureMove(from: Vec3, to: Vec3, radius: number): MoveEngagement {
    finitePoint(from);
    finitePoint(to);
    positiveRadius(radius);
    const z = Math.min(from[2], to[2]) - this.verticalTolerance,
      length = Math.hypot(to[0] - from[0], to[1] - from[1]);
    if (z >= this.stockTop) return { length, sweptArea: 0, newArea: 0, averageWidth: 0 };
    const a = { x: from[0], y: from[1] },
      b = { x: to[0], y: to[1] };
    const material = this.queryMaterial(a, b, radius + this.pathTolerance);
    const sweptArea = material.length ? Math.max(0, polyArea(material)) : 0;
    if (!material.length) return { length, sweptArea: 0, newArea: 0, averageWidth: 0 };
    const newArea = Math.max(0, polyArea(this.subtractSweeps(material, this.index.at(this.sweeps, z, a, b, radius), a, b)));
    return { length, sweptArea, newArea, averageWidth: length > 0 ? newArea / length : Infinity };
  }
}
