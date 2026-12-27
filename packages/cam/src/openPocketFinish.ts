import { areaD, type PathD, type PathsD } from 'clipper2-ts';
import { geometryTolerances } from './accuracy';
import { buildRegionBoxes, insideRegionBoxes, offset, segmentInsideBoxes, type RegionBox, type Vec3 } from './geom';
import type { MotionRole } from './motion';
import { depthLevels, dist2, finishRoles, offsetToleranceFor } from './passPlanning';
import { buildProfileLeadPass, buildProfileLeads, type ProfileLeadGeometry, type Pt2 } from './profileLeads';
import type { StockModel } from './stock';
import type { CamSettings, Pass } from './toolpathTypes';

const kMaxFinishClearLinkMm = 85;

/** True when all interior samples along `a -> b` stay inside `boxes` (endpoint `b` may lie on the boundary). */
function segmentInsideRegion(a: Pt2, b: Pt2, boxes: readonly RegionBox[], includeEnd = true): boolean {
  if (!segmentInsideBoxes(a, b, boxes, { includeStart: true, includeEnd })) return false;
  if (!includeEnd) {
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (Math.max(2, Math.ceil(len / 0.5)) > 1) {
      const t = 1 - 0.02 / Math.max(0.1, len);
      if (t > 0 && t < 1 && !insideRegionBoxes({ x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) }, boxes)) return false;
    }
  }
  return true;
}

/** Find a cleared point near `p` inside `clearedCentersBoxes` with a safe lead chord inside `clipBoxes`. */
function findClearedEndpoint(
  p: Pt2,
  clearedCentersBoxes: readonly RegionBox[],
  clipBoxes: readonly RegionBox[],
  localStock: StockModel,
  r: number,
  zProbe: number | undefined,
  maxSearchDist: number
): Pt2 | undefined {
  const clearAt = (q: Pt2) => zProbe === undefined || localStock.certifyLink([q.x, q.y, zProbe], [q.x, q.y, zProbe], r).clear;
  if (insideRegionBoxes(p, clearedCentersBoxes) && clearAt(p)) return p;
  let bestD2 = Infinity;
  let bestQ: Pt2 | undefined;
  for (const { path: loop } of clearedCentersBoxes) {
    for (let i = 0; i < loop.length; i++) {
      const a = loop[i]!,
        b = loop[(i + 1) % loop.length]!;
      const dx = b.x - a.x,
        dy = b.y - a.y,
        l2 = dx * dx + dy * dy;
      const t = l2 > 0 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2)) : 0;
      const q = t === 0 ? a : t === 1 ? b : { x: a.x + t * dx, y: a.y + t * dy };
      const d2 = dist2(p, q);
      if (d2 < bestD2) {
        bestD2 = d2;
        bestQ = q;
      }
    }
  }
  if (!bestQ || bestD2 > maxSearchDist * maxSearchDist) return undefined;
  const d = Math.sqrt(bestD2);
  if (d <= 1e-9) return undefined;
  const ux = (bestQ.x - p.x) / d,
    uy = (bestQ.y - p.y) / d;
  // Keep lead segments >= 0.15 mm where possible to avoid tiny cutting line blocks, and nudge slightly inside `clearedCenters`.
  const step = Math.max(d + 0.02, 0.15);
  const nudged = { x: p.x + ux * step, y: p.y + uy * step };
  let cand = insideRegionBoxes(nudged, clearedCentersBoxes) ? nudged : bestQ;
  if (Math.hypot(cand.x - p.x, cand.y - p.y) < 0.11 || !segmentInsideRegion(cand, p, clipBoxes, false)) return undefined;
  if (!clearAt(cand)) {
    const deeper = { x: p.x + ux * (d + 0.05), y: p.y + uy * (d + 0.05) };
    if (!insideRegionBoxes(deeper, clearedCentersBoxes) || !segmentInsideRegion(deeper, p, clipBoxes, false) || !clearAt(deeper))
      return undefined;
    cand = deeper;
  }
  return cand;
}

interface ClosedFinishFeature {
  line: PathD;
  leadGeom?: ProfileLeadGeometry;
}

interface OpenFinishFeature {
  idx: number;
  line: PathD;
  entryClear?: Pt2;
  exitClear?: Pt2;
}

export interface OpenPocketFinishParams {
  finishLines: PathsD;
  free: PathsD;
  clipArea: PathsD;
  topZ: number;
  floorZ: number;
  stepdown: number;
  r: number;
  allowance: number;
  openingReserve: number;
  pathTol: number;
  s: CamSettings;
  localStock: StockModel;
  getLast: () => Vec3 | undefined;
  emit: (pass: Pass) => void;
}

/** Finish open-pocket walls at bounded axial depths, climb (`wallsOnRight` always keeps material on the right). */
export function openPocketFinishPasses(p: OpenPocketFinishParams): void {
  const { finishLines, free, clipArea, topZ, floorZ, stepdown, r, allowance, openingReserve, pathTol, s, localStock, getLast, emit } = p;
  const finishLevels = depthLevels(topZ, floorZ, s.pocketFinishStepdown ?? stepdown);
  if (!finishLines.length || !finishLevels.length) return;

  const offsetTol = offsetToleranceFor(s);
  const offsetPaths = (paths: PathsD, delta: number) => offset(paths, delta, offsetTol);
  const ffeed = s.finishFeed ?? s.feed * s.pocketFinishFeedFactor;
  const leadTol = geometryTolerances(s.geometryTolerance, s.sourceTolerance).lead;
  const leadInFeed = s.leadFeed ?? s.feed;
  const leadOutFeed = s.leadOutFeed ?? leadInFeed;
  const transitionFeed = s.transitionFeed ?? s.feed;
  const zProbe = floorZ + 2 * localStock.verticalTolerance + 1e-3;
  const hasClearedDepth = zProbe <= topZ;
  const roughCleared = hasClearedDepth ? localStock.clearedAt(floorZ + localStock.verticalTolerance) : [];
  const clearedCenters = roughCleared.length
    ? (() => {
        const safe = offsetPaths(roughCleared, -(r + pathTol + localStock.tolerance + 0.15));
        return safe.length ? safe : offsetPaths(roughCleared, -(r + pathTol + localStock.tolerance + 0.05));
      })()
    : [];

  const freeBoxes = buildRegionBoxes(free);
  const clearedCentersBoxes = clearedCenters.length ? buildRegionBoxes(clearedCenters) : [];
  const clipBoxes = clearedCenters.length ? buildRegionBoxes(clipArea) : [];
  const pointClearAtProbe = (pt: Pt2) => localStock.certifyLink([pt.x, pt.y, zProbe], [pt.x, pt.y, zProbe], r).clear;
  const linkClearAt = (a: Pt2, b: Pt2, z: number) =>
    Math.hypot(a.x - b.x, a.y - b.y) <= kMaxFinishClearLinkMm && localStock.certifyLink([a.x, a.y, z], [b.x, b.y, z], r).clear;

  const closedFeatures: ClosedFinishFeature[] = [];
  const openFeatures: OpenFinishFeature[] = [];

  for (const line of finishLines) {
    const isClosed = line.length >= 3 && dist2(line[0]!, line[line.length - 1]!) < 1e-6;
    if (isClosed) {
      const ring = line.slice(0, -1);
      let leadGeom =
        ring.length >= 3 && Math.abs(areaD(ring)) > 1e-6
          ? buildProfileLeads({
              loop: ring,
              toolRadius: r,
              offsetTolerance: offsetTol,
              pathTolerance: pathTol,
              leadTolerance: leadTol,
              clearedInterior: free,
              inside: areaD(ring) > 0,
            })
          : undefined;
      if (leadGeom && hasClearedDepth && (!pointClearAtProbe(leadGeom.leadStart) || !pointClearAtProbe(leadGeom.leadEnd))) {
        // When allowance > r, try extending leadStart/leadEnd along the inward normal into rough-cleared stock.
        const mx = (leadGeom.leadStart.x + leadGeom.leadEnd.x) / 2 - leadGeom.entryPoint.x;
        const my = (leadGeom.leadStart.y + leadGeom.leadEnd.y) / 2 - leadGeom.entryPoint.y;
        const ml = Math.hypot(mx, my);
        let extended: ProfileLeadGeometry | undefined;
        if (ml > 1e-9 && allowance > r) {
          const nx = mx / ml,
            ny = my / ml;
          for (const extra of [
            allowance - r + openingReserve + pathTol + offsetTol,
            allowance - r + openingReserve + 2 * pathTol + offsetTol + 0.1,
          ]) {
            const ns = { x: leadGeom.leadStart.x + extra * nx, y: leadGeom.leadStart.y + extra * ny };
            const ne = { x: leadGeom.leadEnd.x + extra * nx, y: leadGeom.leadEnd.y + extra * ny };
            if (
              segmentInsideRegion(ns, leadGeom.leadStart, freeBoxes) &&
              segmentInsideRegion(leadGeom.leadEnd, ne, freeBoxes) &&
              pointClearAtProbe(ns) &&
              pointClearAtProbe(ne)
            ) {
              extended = {
                ...leadGeom,
                leadStart: ns,
                leadEnd: ne,
                leadIn: [ns, ...leadGeom.leadIn],
                leadOut: [...leadGeom.leadOut, ne],
              };
              break;
            }
          }
        }
        leadGeom = extended;
      }
      closedFeatures.push({ line, leadGeom });
    } else {
      const searchDist = Math.max(2 * r, r + allowance + 1);
      const probeZ = hasClearedDepth ? zProbe : undefined;
      const entryClear = clearedCentersBoxes.length
        ? findClearedEndpoint(line[0]!, clearedCentersBoxes, clipBoxes, localStock, r, probeZ, searchDist)
        : undefined;
      const exitClear = clearedCentersBoxes.length
        ? findClearedEndpoint(line[line.length - 1]!, clearedCentersBoxes, clipBoxes, localStock, r, probeZ, searchDist)
        : undefined;
      openFeatures.push({ idx: openFeatures.length, line, entryClear, exitClear });
    }
  }

  const canDirectHorizontal = (from: Vec3 | undefined, destXY: Pt2, z: number, maxDist = kMaxFinishClearLinkMm): boolean => {
    if (!from || from[2] < z - 1e-9) return false;
    const d = Math.hypot(from[0] - destXY.x, from[1] - destXY.y);
    if (d <= 1e-9) return true;
    if (d > maxDist || from[2] <= floorZ + 2 * localStock.verticalTolerance + 1e-6) return false;
    return localStock.certifyLink(from, [destXY.x, destXY.y, from[2]], r).clear;
  };

  // Cut closed finish features (e.g. islands) feature-by-feature across depths using tangent leads.
  const remainingClosed = [...closedFeatures];
  while (remainingClosed.length) {
    const last = getLast();
    let bestIdx = 0,
      bestD2 = Infinity;
    for (let i = 0; i < remainingClosed.length; i++) {
      const feat = remainingClosed[i]!;
      const target = feat.leadGeom ? feat.leadGeom.leadStart : feat.line[0]!;
      const d2 = last ? dist2({ x: last[0], y: last[1] }, target) : 0;
      if (d2 < bestD2) {
        bestD2 = d2;
        bestIdx = i;
      }
    }
    const feat = remainingClosed.splice(bestIdx, 1)[0]!;
    for (const z of finishLevels) {
      const curLast = getLast();
      if (feat.leadGeom) {
        const direct = canDirectHorizontal(curLast, feat.leadGeom.leadStart, z, Infinity);
        let pass = buildProfileLeadPass(feat.leadGeom, {
          z,
          ...(direct ? { prevZ: curLast![2] } : {}),
          feed: ffeed,
          phase: 'finish',
          settings: s,
          link: direct ? 'direct' : 'retract',
        });
        if (direct && Math.abs(curLast![2] - z) <= 1e-9 && pass.pts.length > 1) {
          pass = {
            ...pass,
            pts: [pass.pts[0]!, ...pass.pts.slice(2)],
            feeds: [pass.feeds[0]!, ...pass.feeds.slice(2)],
            roles: pass.roles ? [pass.roles[0]!, ...pass.roles.slice(2)] : undefined,
          };
        }
        emit({ ...finishRoles(pass), materialSide: 'right' });
      } else {
        // Narrow-channel fallback: step down vertically at sameXY if already at loop start, otherwise retract safely.
        const p0 = feat.line[0]!;
        const sameXY = !!curLast && curLast[2] > z + 1e-9 && Math.hypot(curLast[0] - p0.x, curLast[1] - p0.y) <= 1e-9;
        if (sameXY) {
          const pts: Vec3[] = [[...curLast!], [curLast![0], curLast![1], z], ...feat.line.slice(1).map(q => [q.x, q.y, z] as Vec3)];
          const feeds = [transitionFeed, s.plungeFeed, ...feat.line.slice(1).map(() => ffeed)];
          const roles: MotionRole[] = ['link', 'plunge', ...feat.line.slice(1).map(() => 'finish' as const)];
          emit({ pts, feeds, roles, phase: 'finish', link: 'direct', materialSide: 'right' });
        } else {
          const pass: Pass = {
            pts: feat.line.map(q => [q.x, q.y, z]),
            feeds: feat.line.map((_, k) => (k === 0 ? s.plungeFeed : ffeed)),
            link: 'retract',
            materialSide: 'right',
          };
          emit({ ...finishRoles(pass), materialSide: 'right' });
        }
      }
    }
  }

  const nOpen = openFeatures.length;
  if (!nOpen) return;

  // Memoize pairwise clear-link checks [exitClear, entryClear] at zProbe across the feature set (0=untested, 1=blocked, 2=clear).
  const chainClear = new Int8Array(nOpen * nOpen);
  const canChainLink = (a: OpenFinishFeature, b: OpenFinishFeature): boolean => {
    if (!hasClearedDepth || !a.exitClear || !b.entryClear) return false;
    const key = a.idx * nOpen + b.idx;
    const cached = chainClear[key]!;
    if (cached !== 0) return cached === 2;
    const ok = linkClearAt(a.exitClear, b.entryClear, zProbe);
    chainClear[key] = ok ? 2 : 1;
    return ok;
  };

  // Cut open wall finish segments depth-by-depth, chaining cleared horizontal links at z_prev > floorZ.
  const hasNextDirectTarget = (exitClear: Pt2, z: number, remainingAtZ: OpenFinishFeature[], nextZ: number | undefined): boolean => {
    if (z <= floorZ + 2 * localStock.verticalTolerance + 1e-6) return false;
    const candidates = remainingAtZ.length ? remainingAtZ : nextZ !== undefined ? openFeatures : [];
    return candidates.some(cand => !!cand.entryClear && linkClearAt(exitClear, cand.entryClear, z));
  };

  const directAtIter = new Uint8Array(nOpen);
  for (let zi = 0; zi < finishLevels.length; zi++) {
    const z = finishLevels[zi]!;
    const nextZ = finishLevels[zi + 1];
    const remaining = [...openFeatures];
    while (remaining.length) {
      const last = getLast();
      let bestIdx = 0,
        bestDirect = false,
        bestHead = false,
        bestD2 = Infinity;

      let anyDirect = false;
      for (let i = 0; i < remaining.length; i++) {
        const cand = remaining[i]!;
        const direct = !!cand.entryClear && canDirectHorizontal(last, cand.entryClear, z);
        directAtIter[i] = direct ? 1 : 0;
        if (direct) anyDirect = true;
      }

      const canChain = hasClearedDepth && remaining.length > 1;
      let anyChain = false;
      if (!anyDirect && canChain) {
        outer: for (let i = 0; i < remaining.length; i++) {
          const a = remaining[i]!;
          if (!a.exitClear) continue;
          for (let j = 0; j < remaining.length; j++) {
            if (i !== j && canChainLink(a, remaining[j]!)) {
              anyChain = true;
              break outer;
            }
          }
        }
      }

      if (anyDirect || anyChain) {
        for (let i = 0; i < remaining.length; i++) {
          const cand = remaining[i]!;
          const direct = directAtIter[i] === 1;
          let head = false;
          if (!direct && canChain && cand.entryClear) {
            head = true;
            for (let j = 0; j < remaining.length; j++) {
              if (i !== j && canChainLink(remaining[j]!, cand)) {
                head = false;
                break;
              }
            }
          }
          const target = direct ? cand.entryClear! : cand.line[0]!;
          const d2 = last ? dist2({ x: last[0], y: last[1] }, target) : 0;
          if (
            (direct && !bestDirect) ||
            (direct === bestDirect && head && !bestHead) ||
            (direct === bestDirect && head === bestHead && d2 < bestD2)
          ) {
            bestIdx = i;
            bestDirect = direct;
            bestHead = head;
            bestD2 = d2;
          }
        }
      }

      const feat = remaining.splice(bestIdx, 1)[0]!;
      const pts: Vec3[] = [];
      const feeds: number[] = [];
      const roles: MotionRole[] = [];
      let link: 'direct' | 'retract' = 'retract';

      if (bestDirect && feat.entryClear && last) {
        link = 'direct';
        if (Math.abs(last[2] - z) <= 1e-9) {
          pts.push([feat.entryClear.x, feat.entryClear.y, z]);
          feeds.push(transitionFeed);
          roles.push('link');
        } else {
          pts.push([feat.entryClear.x, feat.entryClear.y, last[2]], [feat.entryClear.x, feat.entryClear.y, z]);
          feeds.push(transitionFeed, s.plungeFeed);
          roles.push('link', 'plunge');
        }
        pts.push([feat.line[0]!.x, feat.line[0]!.y, z]);
        feeds.push(leadInFeed);
        roles.push('lead-in');
      } else {
        pts.push([feat.line[0]!.x, feat.line[0]!.y, z]);
        feeds.push(s.plungeFeed);
        roles.push('approach');
      }

      for (const q of feat.line.slice(1)) {
        pts.push([q.x, q.y, z]);
        feeds.push(ffeed);
        roles.push('finish');
      }

      if (feat.exitClear && hasNextDirectTarget(feat.exitClear, z, remaining, nextZ)) {
        pts.push([feat.exitClear.x, feat.exitClear.y, z]);
        feeds.push(leadOutFeed);
        roles.push('lead-out');
      }

      emit({ pts, feeds, roles, phase: 'finish', link, materialSide: 'right' });
    }
  }
}
