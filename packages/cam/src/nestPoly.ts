import { areaD, differenceD, EndType, FillRule, inflatePathsD, JoinType, unionD, type PathsD } from 'clipper2-ts';
import { PRECISION } from './geom';
import {
  nestRects,
  normalizeAngleDeg,
  toPlacementFields,
  type NestItem,
  type NestOptions,
  type NestResult,
  type Placement,
  type Poly2D,
  type RotationPolicy,
} from './nest';
import {
  compilePoly,
  ensureCCW,
  inCompiledLoop,
  insideParity,
  isPureAxisRect,
  packLoop,
  polyInsideHole,
  polysOverlap,
  rasterizeMasks,
  rectPath,
  sameShape,
  sumAbsArea,
  testMask,
  toPathD,
  transformPaths,
  type CompiledPoly,
  type MaskGrid,
  type OriTemplate,
} from './nestPolyGeom';
import { simplifyLoop } from './simplifyLoop';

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

const EPS = 1e-6;
const CONCAVE_SEEDS: readonly [number, number][] = [
  [0.5, 0.5],
  [0.25, 0.25],
  [0.75, 0.25],
  [0.25, 0.75],
  [0.75, 0.75],
];
const POLICY_ANGLES: Record<RotationPolicy, readonly number[]> = {
  none: [0],
  grain: [0, 180],
  cardinal: [0, 90, 180, 270],
  free: [0, 45, 90, 135, 180, 225, 270, 315],
};

function candidateAngles(item: PolyNestItem, opts: PolyNestOptions): number[] {
  if (item.anglesDeg?.length) return [...new Set(item.anglesDeg.map(a => normalizeAngleDeg(a)))];
  const policy = opts.rotation ?? 'grain';
  if (policy === 'none') return [0];
  if (item.grain === true) return [0, 180];
  if (item.grain === false || (item.canRotate === true && opts.rotation === undefined)) {
    return policy === 'free' ? [...POLICY_ANGLES.free] : [...POLICY_ANGLES.cardinal];
  }
  return [...POLICY_ANGLES[policy]];
}

interface PreparedOri {
  angleDeg: number;
  box: { minX: number; minY: number; w: number; h: number };
  raw: CompiledPoly;
  dilated: CompiledPoly;
  rawLoops: PathsD;
  holesLocal: PathsD;
}

interface PreparedItem {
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

function prepareItems(items: PolyNestItem[], opts: PolyNestOptions): PreparedItem[] {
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

interface HoleBin {
  parentId: string;
  compiled: CompiledPoly;
  area: number;
  placed: { poly: CompiledPoly; x: number; y: number }[];
}

interface PlacedObstacle {
  dilated: CompiledPoly;
  x: number;
  y: number;
  rawBounds: { minX: number; minY: number; maxX: number; maxY: number };
  concavityWaste: number;
}

interface SheetPacked {
  placements: Placement[];
  unplaced: string[];
  maxX: number;
  maxY: number;
  netArea: number;
}

const axisCoords = (min: number, max: number, extras: number[], step: number) => {
  const arr = [min, ...extras.filter(v => v > min + 1e-3 && v <= max + 1e-3)];
  for (let v = min + step; v <= max + EPS; v += step) arr.push(Math.min(v, max));
  return arr.sort((a, b) => a - b);
};

function packSheet(
  order: PreparedItem[],
  bin: { w: number; h: number },
  opts: PolyNestOptions,
  scoreMode: 'bl' | 'bbox' | 'left',
  templateCache: Map<PreparedOri, OriTemplate>,
  cell: number,
  abortArea?: number
): SheetPacked | undefined {
  const { gap, margin } = opts;
  const keepOuts = opts.keepOuts ?? [];
  const allowInHole = opts.allowInHole ?? true;
  const inHoleGap = Math.max(gap, opts.inHoleGap ?? gap);
  const halfGap = gap / 2;
  const padCells = Math.ceil((halfGap + (opts.simplifyEps ?? 0.15) + 0.25 + cell) / cell);
  const bx0Cells = -padCells;
  const by0Cells = -padCells;
  const cols = Math.ceil(bin.w / cell) + 2 * padCells + 2;
  const rowWords = Math.ceil(cols / 32);
  const maxRows = Math.ceil(bin.h / cell) + 2 * padCells + 2;
  const estTotalArea = order.reduce((s, it) => s + it.netArea, 0);
  const maxItemH = Math.max(0, ...order.flatMap(it => it.oris.map(o => o.box.h)));
  const estH = Math.min(bin.h, Math.max(maxItemH + 2 * margin, (estTotalArea / Math.max(1, bin.w - 2 * margin)) * 2.5 + 2 * margin));
  let allocRows = Math.min(maxRows, Math.max(32, Math.ceil(estH / cell) + 2 * padCells + 16));
  const boardMask: MaskGrid = { inner: new Uint32Array(allocRows * rowWords), outer: new Uint32Array(allocRows * rowWords), rowWords };

  const ensureRows = (neededRow: number) => {
    if (neededRow < allocRows) return;
    const nextRows = Math.min(maxRows, Math.max(neededRow + 16, allocRows * 2));
    const nextIn = new Uint32Array(nextRows * rowWords);
    const nextOut = new Uint32Array(nextRows * rowWords);
    nextIn.set(boardMask.inner);
    nextOut.set(boardMask.outer);
    boardMask.inner = nextIn;
    boardMask.outer = nextOut;
    allocRows = nextRows;
  };

  const obstacles: PlacedObstacle[] = [];
  for (const k of keepOuts) {
    const kp = compilePoly([rectPath(k.x - halfGap, k.y - halfGap, k.x + k.w + halfGap, k.y + k.h + halfGap)]);
    ensureRows(Math.ceil((kp.bounds.maxY - margin - by0Cells * cell) / cell) + 1);
    rasterizeMasks(kp, -margin, -margin, cell, cols, allocRows, boardMask, bx0Cells, by0Cells);
    obstacles.push({ dilated: kp, x: 0, y: 0, rawBounds: kp.bounds, concavityWaste: 0 });
  }

  const getTemplate = (ori: PreparedOri): OriTemplate => {
    let t = templateCache.get(ori);
    if (!t) {
      const idx0 = Math.floor(ori.dilated.bounds.minX / cell);
      const idy0 = Math.floor(ori.dilated.bounds.minY / cell);
      const tw = Math.ceil((ori.dilated.bounds.maxX - idx0 * cell) / cell) + 1;
      const th = Math.ceil((ori.dilated.bounds.maxY - idy0 * cell) / cell) + 1;
      const twWords = Math.ceil(tw / 32);
      t = { idx0, idy0, twWords, th, rowWords: twWords, inner: new Uint32Array(th * twWords), outer: new Uint32Array(th * twWords) };
      rasterizeMasks(ori.dilated, -idx0 * cell, -idy0 * cell, cell, tw, th, t, 0, 0);
      templateCache.set(ori, t);
    }
    return t;
  };

  const collidesAt = (poly: CompiledPoly, x: number, y: number): boolean => {
    for (let i = obstacles.length - 1; i >= 0; i--) {
      const o = obstacles[i]!;
      if (polysOverlap(poly, x, y, o.dilated, o.x, o.y)) return true;
    }
    return false;
  };

  const binarySlide = (lo: number, hi: number, fixed: number, horiz: boolean, valid: (x: number, y: number) => boolean, steps = 8) => {
    if (hi <= lo + 1e-9) return lo;
    let a = lo;
    let b = hi;
    if (horiz ? valid(a, fixed) : valid(fixed, a)) return a;
    for (let s = 0; s < steps; s++) {
      const m = (a + b) * 0.5;
      if (horiz ? valid(m, fixed) : valid(fixed, m)) b = m;
      else a = m;
    }
    return b;
  };

  const slideDLD = (valid: (x: number, y: number) => boolean, x0: number, y0: number, minPx: number, minPy: number, steps: number) => {
    let dy = binarySlide(minPy, y0, x0, false, valid, steps);
    const dx = binarySlide(minPx, x0, dy, true, valid, steps);
    if (dx < x0 - 1e-5) dy = binarySlide(minPy, dy, dx, false, valid, 3);
    return { x: dx, y: dy };
  };

  const slideLDL = (valid: (x: number, y: number) => boolean, x0: number, y0: number, minPx: number, minPy: number, steps: number) => {
    let lx = binarySlide(minPx, x0, y0, true, valid, steps);
    const ly = binarySlide(minPy, y0, lx, false, valid, steps);
    if (ly < y0 - 1e-5) lx = binarySlide(minPx, lx, ly, true, valid, 3);
    return { x: lx, y: ly };
  };

  const compactFast = (ori: PreparedOri, x0: number, y0: number, minPx: number, minPy: number): { x: number; y: number } => {
    const valid = (x: number, y: number) => !collidesAt(ori.dilated, x, y);
    const steps = order.length > 20 ? 5 : 6;
    return scoreMode === 'bl' ? slideDLD(valid, x0, y0, minPx, minPy, steps) : slideLDL(valid, x0, y0, minPx, minPy, steps);
  };

  const compactPolish = (ori: PreparedOri, x0: number, y0: number, minPx: number, minPy: number): { x: number; y: number } => {
    const valid = (x: number, y: number) => !collidesAt(ori.dilated, x, y);
    const p1 = slideLDL(valid, x0, y0, minPx, minPy, 8);
    const p2 = slideDLD(valid, x0, y0, minPx, minPy, 8);
    const s1 = scoreMode === 'bl' ? [p1.y + ori.box.h, p1.x] : scoreMode === 'left' ? [p1.x, p1.y + ori.box.h] : [p1.x + ori.box.w, p1.y];
    const s2 = scoreMode === 'bl' ? [p2.y + ori.box.h, p2.x] : scoreMode === 'left' ? [p2.x, p2.y + ori.box.h] : [p2.x + ori.box.w, p2.y];
    return s2[0]! < s1[0]! - 1e-6 || (Math.abs(s2[0]! - s1[0]!) <= 1e-6 && s2[1]! < s1[1]!) ? p2 : p1;
  };

  const holeBins: HoleBin[] = [];
  const registerHoles = (item: PreparedItem, ori: PreparedOri, px: number, py: number) => {
    if (!allowInHole || !ori.holesLocal.length) return;
    const holeArcTol = inHoleGap > 0 ? Math.min(0.05, Math.max(0.005, inHoleGap * 0.02)) : 0;
    let usable = inflatePathsD(
      ori.holesLocal.map(l => l.map(p => ({ x: p.x + px, y: p.y + py }))),
      -(inHoleGap + holeArcTol),
      JoinType.Round,
      EndType.Polygon,
      2,
      PRECISION,
      holeArcTol
    );
    if (!usable.length) return;
    if (keepOuts.length) {
      usable = differenceD(
        usable,
        keepOuts.map(k => rectPath(k.x - gap, k.y - gap, k.x + k.w + gap, k.y + k.h + gap)),
        FillRule.NonZero,
        PRECISION
      );
    }
    const holes = usable.filter(p => areaD(p) < -1);
    for (const rawOuter of usable.filter(p => areaD(p) > 1)) {
      const outer =
        rawOuter.length > 48
          ? inflatePathsD([ensureCCW(simplifyLoop(rawOuter, 0.15))], -(0.15 + 0.04), JoinType.Round, EndType.Polygon, 2, PRECISION, 0.04)[0]
          : rawOuter;
      if (!outer || outer.length < 3) continue;
      const compiled = compilePoly([outer, ...holes.filter(h => h[0] && inCompiledLoop(h[0].x, h[0].y, packLoop(outer)))]);
      if (compiled.bounds.w >= 1 && compiled.bounds.h >= 1)
        holeBins.push({ parentId: item.id, compiled, area: Math.abs(areaD(outer)), placed: [] });
    }
  };

  const tryPlaceInHole = (item: PreparedItem): Placement | undefined => {
    if (!allowInHole || !holeBins.length) return undefined;
    for (const hb of [...holeBins].filter(b => b.area >= item.netArea).sort((a, b) => a.area - b.area)) {
      const b = hb.compiled.bounds;
      for (const ori of item.oris) {
        if (ori.box.w > b.w + EPS || ori.box.h > b.h + EPS) continue;
        const step = Math.max(2, Math.min(b.w, b.h) / 18);
        const probe = ori.raw.probes[0];
        const valid = (x: number, y: number) =>
          (!probe || insideParity(probe.x + x, probe.y + y, hb.compiled)) &&
          hb.placed.every(pl => !polysOverlap(ori.dilated, x, y, pl.poly, pl.x, pl.y)) &&
          polyInsideHole(ori.raw, x, y, hb.compiled);
        const ys = axisCoords(
          b.minY,
          b.maxY - ori.box.h,
          hb.placed.flatMap(p => [p.poly.bounds.maxY + p.y, p.poly.bounds.maxY + p.y - ori.dilated.bounds.minY]),
          step
        );
        const xs = axisCoords(
          b.minX,
          b.maxX - ori.box.w,
          hb.placed.flatMap(p => [p.poly.bounds.maxX + p.x, p.poly.bounds.maxX + p.x - ori.dilated.bounds.minX]),
          step
        );
        let hitX = -1;
        let hitY = -1;
        outerLoop: for (const y of ys)
          for (const x of xs)
            if (valid(x, y)) {
              hitX = x;
              hitY = y;
              break outerLoop;
            }
        if (hitX < 0) continue;
        const dy = binarySlide(b.minY, hitY, hitX, false, valid, 8);
        const dx = binarySlide(b.minX, hitX, dy, true, valid, 8);
        hb.placed.push({ poly: ori.dilated, x: dx, y: dy });
        return { id: item.id, x: dx, y: dy, ...toPlacementFields(ori.angleDeg, hb.parentId) };
      }
    }
    return undefined;
  };

  const placements: Placement[] = [];
  const unplaced: string[] = [];
  let maxX = 0;
  let maxY = 0;
  let netArea = 0;

  for (const item of order) {
    const inHole = tryPlaceInHole(item);
    if (inHole) {
      placements.push(inHole);
      netArea += item.netArea;
      continue;
    }
    let best: { ori: PreparedOri; x: number; y: number; rawX: number; rawY: number; s1: number; s2: number; s3: number } | undefined;
    for (const ori of item.oris) {
      const minPx = margin;
      const maxPx = bin.w - margin - ori.box.w;
      const minPy = margin;
      const maxPy = bin.h - margin - ori.box.h;
      if (maxPx < minPx - EPS || maxPy < minPy - EPS) continue;
      const tpl = getTemplate(ori);
      const gxMax = Math.floor((maxPx - minPx + EPS) / cell);
      const gyMax = Math.floor((maxPy - minPy + EPS) / cell);
      const tryExactSpot = (x: number, y: number, skipInitialCheck = false): boolean => {
        if (x < minPx - EPS || x > maxPx + EPS || y < minPy - EPS || y > maxPy + EPS) return false;
        const cx = Math.max(minPx, Math.min(maxPx, x));
        const cy = Math.max(minPy, Math.min(maxPy, y));
        if (!skipInitialCheck) {
          const probe = ori.dilated.probes[0];
          if (probe) {
            const pc = Math.floor((probe.x + cx - margin) / cell) - bx0Cells;
            const pr = Math.floor((probe.y + cy - margin) / cell) - by0Cells;
            if (
              pc >= 0 &&
              pc < cols &&
              pr >= 0 &&
              pr < allocRows &&
              (boardMask.inner[pr * rowWords + (pc >>> 5)]! & (1 << (pc & 31))) !== 0
            )
              return false;
          }
          if (collidesAt(ori.dilated, cx, cy)) return false;
        }
        const c = compactFast(ori, cx, cy, minPx, minPy);
        const s1 =
          scoreMode === 'bl'
            ? c.y + ori.box.h
            : scoreMode === 'left'
              ? c.x
              : Math.max(maxX, c.x + ori.box.w) * Math.max(maxY, c.y + ori.box.h);
        const s2 = scoreMode === 'bl' ? c.x : c.y + ori.box.h;
        const s3 = scoreMode === 'bl' || scoreMode === 'left' ? c.y : c.x;
        if (!best || s1 < best.s1 - EPS || (s1 <= best.s1 + EPS && (s2 < best.s2 - EPS || (s2 <= best.s2 + EPS && s3 < best.s3 - EPS))))
          best = { ori, x: c.x, y: c.y, rawX: cx, rawY: cy, s1, s2, s3 };
        return true;
      };
      const scanExactRow = (y: number): boolean => {
        for (let gx = 0; gx <= gxMax; gx++) if (tryExactSpot(minPx + gx * cell, y)) return true;
        return maxPx > minPx + gxMax * cell + EPS && tryExactSpot(maxPx, y);
      };
      const isSmallOrder = order.length <= 20;
      const maxSeedObs = isSmallOrder ? obstacles.length : 8;
      const concavityThresh = item.netArea * (isSmallOrder ? 0.5 : 0.9);
      let checkedSeedObs = 0;
      for (let oi = obstacles.length - 1; oi >= 0 && checkedSeedObs < maxSeedObs; oi--) {
        const obs = obstacles[oi]!;
        if (obs.concavityWaste < concavityThresh) continue;
        const rb = obs.rawBounds;
        const obW = rb.maxX - rb.minX;
        const obH = rb.maxY - rb.minY;
        if (ori.box.w > obW + EPS || ori.box.h > obH + EPS) continue;
        checkedSeedObs++;
        const xSpan = Math.max(0, obW - ori.box.w);
        const ySpan = Math.max(0, obH - ori.box.h);
        for (const [tx, ty] of CONCAVE_SEEDS) tryExactSpot(rb.minX + xSpan * tx, rb.minY + ySpan * ty);
        if (isSmallOrder && (xSpan < cell || ySpan < cell)) {
          for (const s of [0.25, 0.4]) {
            const dx = s * obW;
            const dy = s * obH;
            const xL = Math.max(minPx, Math.min(maxPx, rb.minX + dx));
            const xR = Math.max(minPx, Math.min(maxPx, rb.maxX - ori.box.w - dx));
            const yB = Math.max(minPy, Math.min(maxPy, rb.minY + dy));
            const yT = Math.max(minPy, Math.min(maxPy, rb.maxY - ori.box.h - dy));
            tryExactSpot(xL, yB);
            tryExactSpot(xR, yB);
            tryExactSpot(xL, yT);
            tryExactSpot(xR, yT);
          }
        }
      }
      let rowsAfterHit = 2;
      for (let gy = 0; gy <= gyMax && (scoreMode !== 'bl' || rowsAfterHit > 0); gy++) {
        const y = minPy + gy * cell;
        if (best && scoreMode === 'bl' && y + ori.box.h > best.s1 + cell + EPS) break;
        const oy = gy + tpl.idy0 - by0Cells;
        ensureRows(oy + tpl.th + 1);
        let rowHit = false;
        for (let gx = 0; gx <= gxMax; gx++) {
          const res = testMask(boardMask, tpl, gx + tpl.idx0 - bx0Cells, oy);
          if (res === 'hit') continue;
          const x = minPx + gx * cell;
          if (res === 'maybe' && collidesAt(ori.dilated, x, y)) continue;
          if (tryExactSpot(x, y, true)) {
            rowHit = true;
            break;
          }
        }
        if (!rowHit && maxPx > minPx + gxMax * cell + EPS && tryExactSpot(maxPx, y)) rowHit = true;
        if (rowHit && scoreMode === 'bl') rowsAfterHit--;
      }
      if (maxPy > minPy + gyMax * cell + EPS) scanExactRow(maxPy);
    }
    if (!best) {
      unplaced.push(item.id);
      continue;
    }
    const { ori } = best;
    const minPx = margin;
    const minPy = margin;
    const polished = compactPolish(ori, best.rawX, best.rawY, minPx, minPy);
    const pS1 =
      scoreMode === 'bl'
        ? polished.y + ori.box.h
        : scoreMode === 'left'
          ? polished.x
          : Math.max(maxX, polished.x + ori.box.w) * Math.max(maxY, polished.y + ori.box.h);
    const pS2 = scoreMode === 'bl' ? polished.x : polished.y + ori.box.h;
    const usePolished = pS1 < best.s1 - EPS || (pS1 <= best.s1 + EPS && pS2 < best.s2 - EPS);
    const x = usePolished ? polished.x : best.x;
    const y = usePolished ? polished.y : best.y;

    ensureRows(Math.ceil((y - margin + ori.dilated.bounds.maxY - by0Cells * cell) / cell) + 1);
    rasterizeMasks(ori.dilated, x - margin, y - margin, cell, cols, allocRows, boardMask, bx0Cells, by0Cells);
    obstacles.push({
      dilated: ori.dilated,
      x,
      y,
      rawBounds: { minX: x, minY: y, maxX: x + ori.box.w, maxY: y + ori.box.h },
      concavityWaste: item.concavityWaste,
    });
    placements.push({ id: item.id, x, y, ...toPlacementFields(ori.angleDeg) });
    registerHoles(item, ori, x, y);
    maxX = Math.max(maxX, x + ori.box.w);
    maxY = Math.max(maxY, y + ori.box.h);
    netArea += item.netArea;
    if (abortArea !== undefined && (maxX + margin) * (maxY + margin) > abortArea * (1 + 1e-9)) return undefined;
  }
  return { placements, unplaced, maxX, maxY, netArea };
}

function buildOrders(prepared: PreparedItem[], allowInHole: boolean): PreparedItem[][] {
  const byInput = (a: PreparedItem, b: PreparedItem) => a.inputIndex - b.inputIndex;
  const raw = [
    [...prepared].sort((a, b) => b.netArea - a.netArea || byInput(a, b)),
    [...prepared].sort((a, b) => Math.max(b.w, b.h) - Math.max(a.w, a.h) || b.netArea - a.netArea || byInput(a, b)),
    [...prepared].sort((a, b) =>
      allowInHole && a.hasHoles !== b.hasHoles
        ? a.hasHoles
          ? -1
          : 1
        : b.concavityWaste - a.concavityWaste || b.w * b.h - a.w * a.h || byInput(a, b)
    ),
  ];
  const selected = prepared.length >= 10 ? [raw[0]!, raw[2]!] : raw;
  const seen = new Set<string>();
  const uniq: PreparedItem[][] = [];
  for (const ord of selected) {
    const sig = ord.map(x => x.inputIndex).join(',');
    if (!seen.has(sig)) {
      seen.add(sig);
      uniq.push(ord);
    }
  }
  return uniq;
}

const elongation = (b: { w: number; h: number }) => Math.max(b.w, b.h) / Math.max(1e-6, Math.min(b.w, b.h));

function fittedCandidateWidths(
  prepared: PreparedItem[],
  gap: number,
  margin: number,
  allowInHole: boolean,
  extra: number[] = []
): number[] {
  const minW = Math.max(1, ...prepared.map(it => Math.min(...it.oris.map(o => o.box.w))));
  const sumW = Math.max(
    minW,
    prepared.reduce((s, it) => s + Math.min(...it.oris.map(o => o.box.w)), 0) + gap * Math.max(0, prepared.length - 1)
  );
  const sumArea = prepared.reduce((s, it) => s + (allowInHole ? it.netArea : it.outerArea), 0);
  const maxW = prepared.length >= 8 ? Math.min(sumW, Math.max(minW, Math.sqrt(sumArea) * 2.5, ...extra.map(w => w - 2 * margin))) : sumW;
  const base =
    prepared.length >= 10
      ? [minW, Math.sqrt(sumArea) * 1.15, Math.sqrt(sumArea) * 1.4, Math.sqrt(sumArea) * 1.75, maxW]
      : [minW, Math.sqrt(sumArea), Math.sqrt(sumArea) * 1.3, Math.sqrt(sumArea) * 1.7, Math.sqrt(sumArea) * 2.2, (minW + maxW) * 0.5, maxW];
  const raw = [...base, ...extra.map(w => w - 2 * margin)].map(w => Math.ceil(Math.max(minW, Math.min(maxW, w)))).sort((a, b) => a - b);
  const uniq: number[] = [];
  for (const w of raw) if (!uniq.length || w - uniq.at(-1)! > 1) uniq.push(w);
  return uniq.slice(0, prepared.length >= 10 ? 5 : 7).map(w => w + 2 * margin);
}

function rectBaseline(items: PolyNestItem[], opts: PolyNestOptions): NestResult | undefined {
  const mapped: NestItem[] = [];
  for (const it of items) {
    const angles = candidateAngles(it, opts);
    if (!angles.includes(0)) return undefined;
    mapped.push({ id: it.id, w: it.w, h: it.h, canRotate: angles.includes(90) });
  }
  return nestRects(mapped, opts);
}

/** True-shape polygon nesting with outward-conservative simplification, dual-bitset grid acceleration, sub-cell compaction, multi-angle rotation, and optional dynamic in-hole packing. */
export function nestPolygons(items: PolyNestItem[], opts: PolyNestOptions): NestResult {
  if (!items.length) {
    return opts.board
      ? { board: opts.board, placements: [], unplaced: [], yield: 0 }
      : { board: { w: 2 * opts.margin, h: 2 * opts.margin }, placements: [], unplaced: [], yield: 0 };
  }
  const allowInHole = opts.allowInHole ?? true;
  const hasAnyHoles = items.some(it => (it.holes?.length ?? 0) > 0);
  if (
    (!allowInHole || !hasAnyHoles) &&
    items.every(it => {
      if (!isPureAxisRect(it)) return false;
      const angles = candidateAngles(it, opts);
      return (
        angles.includes(0) &&
        angles.every(a => a === 0 || a === 90 || a === 180 || a === 270) &&
        (!angles.includes(270) || angles.includes(90))
      );
    })
  ) {
    return nestRects(
      items.map(it => ({ id: it.id, w: it.w, h: it.h, canRotate: candidateAngles(it, opts).includes(90) })),
      opts
    );
  }
  const prepared = prepareItems(items, opts);
  const index = new Map(items.map((it, i) => [it.id, i]));
  const byInput = <T>(xs: T[], id: (x: T) => string) => [...xs].sort((a, b) => index.get(id(a))! - index.get(id(b))!);
  const finish = (board: { w: number; h: number }, p: SheetPacked): NestResult => ({
    board,
    placements: byInput(p.placements, pl => pl.id),
    unplaced: byInput(p.unplaced, id => id),
    yield: board.w * board.h > 0 ? p.netArea / (board.w * board.h) : 0,
  });
  const orders = buildOrders(prepared, allowInHole);
  const scoreModes: ('bl' | 'bbox')[] = items.length <= 12 && !opts.quick ? ['bl', 'bbox'] : ['bl'];

  if (opts.board) {
    const bin = opts.board;
    const cell = Math.max(2.0, Math.min(bin.w, bin.h) / 160, Math.max(bin.w, bin.h) / 256);
    const tplCache = new Map<PreparedOri, OriTemplate>();
    let best: SheetPacked | undefined;
    const maxPostpone = opts.quick || items.length > 20 ? 0 : Math.min(4, items.length - 1);
    for (let postpone = 0; postpone <= maxPostpone && (!postpone || best!.unplaced.length > 0); postpone++) {
      for (const baseOrder of orders) {
        const order = postpone ? [...baseOrder.slice(postpone), ...baseOrder.slice(0, postpone)] : baseOrder;
        for (const mode of scoreModes) {
          const p = packSheet(order, bin, opts, mode, tplCache, cell);
          if (
            p &&
            (!best || p.netArea > best.netArea + EPS || (p.netArea >= best.netArea - EPS && p.maxX * p.maxY < best.maxX * best.maxY - EPS))
          )
            best = p;
        }
      }
    }
    if (best && best.unplaced.length > 0 && items.length <= 12 && !opts.quick) {
      for (const order of orders) {
        const p = packSheet(order, bin, opts, 'left', tplCache, cell);
        if (p && (p.netArea > best.netArea + EPS || (p.netArea >= best.netArea - EPS && p.maxX * p.maxY < best.maxX * best.maxY - EPS)))
          best = p;
      }
    }
    const polyRes = finish(bin, best ?? { placements: [], unplaced: items.map(i => i.id), maxX: 0, maxY: 0, netArea: 0 });
    const rb = rectBaseline(items, opts);
    if (rb && rb.unplaced.length < polyRes.unplaced.length) {
      const placedSet = new Set(rb.placements.map(p => p.id));
      const rbNet = prepared.filter(p => placedSet.has(p.id)).reduce((s, p) => s + p.netArea, 0);
      if (rbNet > (best?.netArea ?? 0) + EPS) return { ...rb, yield: bin.w * bin.h > 0 ? rbNet / (bin.w * bin.h) : 0 };
    }
    return polyRes;
  }

  const keepOuts = opts.keepOuts ?? [];
  const rb = rectBaseline(items, opts);
  const maxH =
    prepared.reduce((s, it) => s + Math.max(it.w, it.h) + opts.gap, 0) +
    2 * opts.margin +
    Math.max(0, ...keepOuts.map(k => k.y + k.h + opts.gap));
  const widths = fittedCandidateWidths(prepared, opts.gap, opts.margin, allowInHole, rb ? [rb.board.w] : []);
  const estTotalArea = prepared.reduce((s, it) => s + it.netArea, 0);
  const maxItemH = Math.max(0, ...prepared.flatMap(it => it.oris.map(o => o.box.h)));

  let best: { board: { w: number; h: number }; p: SheetPacked } | undefined;
  const rbArea = rb ? rb.board.w * rb.board.h : Infinity;
  const autoModes: ('bl' | 'bbox')[] = items.length <= 8 && !opts.quick ? ['bl', 'bbox'] : ['bl'];
  for (const w of widths) {
    const estH = Math.min(
      maxH,
      Math.max(maxItemH + 2 * opts.margin, (estTotalArea / Math.max(1, w - 2 * opts.margin)) * 2.5 + 2 * opts.margin)
    );
    const cell = Math.max(2.0, w / 220, estH / 220);
    const tplCache = new Map<PreparedOri, OriTemplate>();
    const blBin = { w, h: maxH };
    for (const order of orders) {
      for (const mode of autoModes) {
        const bin = mode === 'bbox' ? { w, h: Math.min(maxH, best ? Math.ceil(best.board.h) : maxH) } : blBin;
        const p = packSheet(order, bin, opts, mode, tplCache, cell, Math.min(rbArea, best ? best.board.w * best.board.h : Infinity));
        if (!p || p.unplaced.length) continue;
        const bw = Math.max(2 * opts.margin, p.maxX + opts.margin, ...keepOuts.map(k => k.x + k.w + opts.margin));
        const bh = Math.max(2 * opts.margin, p.maxY + opts.margin, ...keepOuts.map(k => k.y + k.h + opts.margin));
        const board = { w: bw, h: bh };
        const a = board.w * board.h;
        const ba = best ? best.board.w * best.board.h : Infinity;
        if (a < ba * (1 - 1e-9) || (a <= ba * (1 + 1e-9) && elongation(board) < elongation(best!.board) - 1e-9)) best = { board, p };
      }
    }
  }
  if (rb && (!best || rbArea < best.board.w * best.board.h * (1 - 1e-9))) return { ...rb, yield: rbArea > 0 ? estTotalArea / rbArea : 0 };
  if (!best) throw new Error('nestPolygons: no board fits the parts');
  return finish(best.board, best.p);
}

export function polyNetArea(outlines: Poly2D[], holes: Poly2D[] = []): number {
  return Math.max(
    0,
    sumAbsArea(outlines.map(toPathD).filter(p => p.length >= 3)) - sumAbsArea(holes.map(toPathD).filter(p => p.length >= 3))
  );
}
