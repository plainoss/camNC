import {
  CAD_GEOMETRY_TOLERANCE,
  placePoint,
  pointInPolygon,
  rotateVector,
  type CadDocument,
  type CadPart,
  type CadPlacement,
  type CadPoint,
  type EvaluatedCadCut,
  type EvaluatedCadPart,
} from '@wbcnc/cad';
import { isEdgeNotch, type CadReportIssue } from '@wbcnc/cad-script';

const kPinHoleMaxDim = 12;
const kPinHoleMinDim = 2;

export interface WorldBox {
  at: [number, number, number];
  size: [number, number, number];
}

export interface ParsedPartCutId {
  stepId: string;
  toolPartId: string;
  toolCopyId?: string;
  piece: string;
}

export const hasDrawnGeometry = (part: CadPart): boolean => part.sketch.entities.some(entity => !entity.construction);

/** Parses `cut-parts:<stepId>:<toolPartId>[:lap][:<copyId>][#<piece>]`, stripping the `:lap` split-joint marker. */
export function parsePartCutId(cutId: string): ParsedPartCutId | undefined {
  if (!cutId.startsWith('cut-parts:')) return undefined;
  const rest = cutId.slice('cut-parts:'.length);
  const colonIdx = rest.indexOf(':');
  if (colonIdx <= 0) return undefined;
  const stepId = rest.slice(0, colonIdx);
  let tail = rest.slice(colonIdx + 1);
  const pieceMatch = /#\d+$/.exec(tail);
  const piece = pieceMatch ? pieceMatch[0] : '';
  if (piece) tail = tail.slice(0, -piece.length);
  tail = tail.replace(/:lap(?=:|$)/, '');
  const copyColon = tail.indexOf(':');
  const toolPartId = copyColon >= 0 ? tail.slice(0, copyColon) : tail;
  const toolCopyId = copyColon >= 0 ? tail.slice(copyColon + 1) || undefined : undefined;
  if (!toolPartId) return undefined;
  return { stepId, toolPartId, toolCopyId, piece };
}

export function pointToSegmentDist(p: CadPoint, a: CadPoint, b: CadPoint): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-12) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

export function minDistanceBetweenPolygons(a: readonly CadPoint[], b: readonly CadPoint[]): number {
  let minD = Infinity;
  for (const p of a) {
    for (let i = 0; i < b.length; i++) {
      const d = pointToSegmentDist(p, b[i]!, b[(i + 1) % b.length]!);
      if (d < minD) minD = d;
    }
  }
  for (const p of b) {
    for (let i = 0; i < a.length; i++) {
      const d = pointToSegmentDist(p, a[i]!, a[(i + 1) % a.length]!);
      if (d < minD) minD = d;
    }
  }
  return minD;
}

/** Works for BOTH through AND blind cuts: true if cut boundary touches or crosses the part outer boundary. */
export function breaksOuterEdge(cut: { outline: CadPoint[]; through: boolean }, outline: CadPoint[]): boolean {
  if (!cut.outline.length || !outline.length) return false;
  if (isEdgeNotch({ through: true, outline: cut.outline }, outline)) return true;
  return minDistanceBetweenPolygons(cut.outline, outline) <= CAD_GEOMETRY_TOLERANCE * 10;
}

export function bbox2d(points: readonly CadPoint[]) {
  const xs = points.map(p => p.x);
  const ys = points.map(p => p.y);
  return {
    minX: Math.min(...xs),
    maxX: Math.max(...xs),
    minY: Math.min(...ys),
    maxY: Math.max(...ys),
  };
}

export function whichEdgeBroken(cut: EvaluatedCadCut, outline: readonly CadPoint[]): string[] {
  const cb = bbox2d(cut.outline);
  const pb = bbox2d(outline);
  const eps = 0.05;
  const edges: string[] = [];
  if (cb.minX <= pb.minX + eps) edges.push('left (-u)');
  if (cb.maxX >= pb.maxX - eps) edges.push('right (+u)');
  if (cb.minY <= pb.minY + eps) edges.push('bottom (-v)');
  if (cb.maxY >= pb.maxY - eps) edges.push('top (+v)');
  return edges.length ? edges : ['outer boundary'];
}

export function worldBoxOf(shape: EvaluatedCadPart, placement: CadPlacement): WorldBox {
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;
  for (const pt of shape.outline) {
    for (const z of [0, shape.thickness]) {
      const [wx, wy, wz] = placePoint(placement, [pt.x, pt.y, z]);
      if (wx < minX) minX = wx;
      if (wy < minY) minY = wy;
      if (wz < minZ) minZ = wz;
      if (wx > maxX) maxX = wx;
      if (wy > maxY) maxY = wy;
      if (wz > maxZ) maxZ = wz;
    }
  }
  return {
    at: [minX, minY, minZ],
    size: [maxX - minX, maxY - minY, maxZ - minZ],
  };
}

export function boxesTouch(a: WorldBox, b: WorldBox, tol = 0.2): boolean {
  return [0, 1, 2].every(axis => a.at[axis]! <= b.at[axis]! + b.size[axis]! + tol && b.at[axis]! <= a.at[axis]! + a.size[axis]! + tol);
}

export function toLocal(placement: CadPlacement, point: [number, number, number]): [number, number, number] {
  const [qx, qy, qz, qw] = placement.rotation;
  return rotateVector(
    [-qx!, -qy!, -qz!, qw!],
    [point[0] - placement.position[0], point[1] - placement.position[1], point[2] - placement.position[2]]
  );
}

/** True when body A genuinely penetrates into a real 2D sketch cut (pocket/through-slot) or profile hole of body B. */
export function seatsInSketchCut(
  shapeA: EvaluatedCadPart,
  placementA: CadPlacement,
  shapeB: EvaluatedCadPart,
  placementB: CadPlacement
): boolean {
  const openings: Array<{ outline: CadPoint[]; zMin: number; zMax: number }> = [];
  for (const cut of shapeB.cuts ?? []) {
    if (cut.id.startsWith('cut-parts:') || !cut.outline.length) continue;
    const zMin = cut.through ? 0 : cut.side === 'underside' ? cut.from : shapeB.thickness - cut.to;
    const zMax = cut.through ? shapeB.thickness : cut.side === 'underside' ? cut.to : shapeB.thickness - cut.from;
    openings.push({ outline: cut.outline, zMin, zMax });
  }
  for (const hole of shapeB.holes ?? []) {
    if (!hole.length) continue;
    openings.push({ outline: hole, zMin: 0, zMax: shapeB.thickness });
  }
  const n = shapeA.outline.length;
  if (!openings.length || !n) return false;

  const bottomVerts = shapeA.outline.map(p => toLocal(placementB, placePoint(placementA, [p.x, p.y, 0])));
  const topVerts = shapeA.outline.map(p => toLocal(placementB, placePoint(placementA, [p.x, p.y, shapeA.thickness])));
  const edges: Array<[[number, number, number], [number, number, number]]> = [];
  for (let i = 0; i < n; i++) {
    const next = (i + 1) % n;
    edges.push([bottomVerts[i]!, bottomVerts[next]!]);
    edges.push([topVerts[i]!, topVerts[next]!]);
    edges.push([bottomVerts[i]!, topVerts[i]!]);
  }

  for (const opening of openings) {
    const depth = opening.zMax - opening.zMin;
    if (depth <= 1e-4) continue;
    // Require positive penetration inside the cut depth so a loose part resting on the outer surface does not pass.
    const margin = Math.min(0.1, depth * 0.25);
    const zLo = opening.zMin + margin;
    const zHi = opening.zMax - margin;
    const zMid = (opening.zMin + opening.zMax) / 2;

    const hits: CadPoint[] = [];
    for (const [a, b] of edges) {
      const az = a[2];
      const bz = b[2];
      if ((az <= zMid && bz >= zMid) || (bz <= zMid && az >= zMid)) {
        const dz = bz - az;
        if (Math.abs(dz) < 1e-9) {
          hits.push({ x: a[0], y: a[1] }, { x: b[0], y: b[1] }, { x: (a[0] + b[0]) / 2, y: (a[1] + b[1]) / 2 });
        } else {
          const t = (zMid - az) / dz;
          hits.push({ x: a[0] + t * (b[0] - a[0]), y: a[1] + t * (b[1] - a[1]) });
        }
      }
    }
    if (hits.length > 0) {
      for (const pt of hits) {
        if (pointInPolygon(pt, opening.outline)) return true;
      }
      // Also test the cross-section centroid and edge midpoints so exact 0-clearance fits hitting cut vertices still register.
      const cx = hits.reduce((sum, p) => sum + p.x, 0) / hits.length;
      const cy = hits.reduce((sum, p) => sum + p.y, 0) / hits.length;
      if (pointInPolygon({ x: cx, y: cy }, opening.outline)) return true;
      const limit = Math.min(hits.length, 24);
      for (let i = 0; i < limit; i++) {
        for (let j = i + 1; j < limit; j++) {
          const mid = { x: (hits[i]!.x + hits[j]!.x) / 2, y: (hits[i]!.y + hits[j]!.y) / 2 };
          if (pointInPolygon(mid, opening.outline)) return true;
        }
      }
    }

    // Fallback for thin parts fully seated inside [zLo, zHi] without crossing zMid.
    for (const verts of [bottomVerts, topVerts]) {
      for (let i = 0; i < n; i++) {
        const p = verts[i]!;
        const q = verts[(i + 1) % n]!;
        if (p[2] >= zLo && p[2] <= zHi && pointInPolygon({ x: p[0], y: p[1] }, opening.outline)) return true;
        const mz = (p[2] + q[2]) / 2;
        if (mz >= zLo && mz <= zHi && pointInPolygon({ x: (p[0] + q[0]) / 2, y: (p[1] + q[1]) / 2 }, opening.outline)) return true;
      }
    }
  }
  return false;
}

export function hasBlindPinHoles(shape: EvaluatedCadPart): boolean {
  let count = 0;
  for (const cut of shape.cuts ?? []) {
    if (cut.through || !cut.outline.length) continue;
    const b = bbox2d(cut.outline);
    const w = b.maxX - b.minX;
    const h = b.maxY - b.minY;
    if (Math.max(w, h) <= kPinHoleMaxDim && Math.min(w, h) >= kPinHoleMinDim) {
      count++;
      if (count >= 2) return true;
    }
  }
  return false;
}

/**
 * Strips an untouched blank starter `Part 1` from a newly created document (mode === 'new') when at least
 * one other real part exists, and filters out its `empty-sketch` warning.
 */
export function stripUnusedStarterPart(
  baseDoc: CadDocument,
  candidateDoc: CadDocument,
  warnings?: readonly CadReportIssue[]
): { document: CadDocument; strippedPartName?: string; warnings?: CadReportIssue[] } {
  if (candidateDoc.parts.length <= 1) {
    return { document: candidateDoc, ...(warnings && { warnings: [...warnings] }) };
  }
  const starter =
    baseDoc.parts.length === 1 && baseDoc.parts[0]!.name === 'Part 1' && !hasDrawnGeometry(baseDoc.parts[0]!)
      ? baseDoc.parts[0]!
      : undefined;
  if (!starter) {
    return { document: candidateDoc, ...(warnings && { warnings: [...warnings] }) };
  }
  const candidateStarter = candidateDoc.parts.find(p => p.id === starter.id);
  if (
    !candidateStarter ||
    candidateStarter.name !== 'Part 1' ||
    hasDrawnGeometry(candidateStarter) ||
    (candidateStarter.features?.length ?? 0) > 0 ||
    (candidateStarter.copies?.length ?? 0) > 0 ||
    candidateStarter.addTo ||
    candidateStarter.sketchOf
  ) {
    return { document: candidateDoc, ...(warnings && { warnings: [...warnings] }) };
  }
  const referenced =
    candidateDoc.parts.some(
      p =>
        p.id !== starter.id &&
        (p.addTo === starter.id ||
          p.sketchOf === starter.id ||
          (p.drawnOn && 'partId' in p.drawnOn.on && p.drawnOn.on.partId === starter.id))
    ) ||
    (candidateDoc.partCuts ?? []).some(step => [...step.targets, ...step.tools].some(ref => ref.split(':')[0] === starter.id)) ||
    (candidateDoc.constructions ?? []).some(plan => plan.members.some(m => m.partId === starter.id)) ||
    (candidateDoc.folders ?? []).some(folder => folder.partIds.includes(starter.id)) ||
    (candidateDoc.planes ?? []).some(
      plane => plane.after === starter.id || (typeof plane.on === 'object' && 'partId' in plane.on && plane.on.partId === starter.id)
    ) ||
    (candidateDoc.mateConnectors ?? []).some(
      mc =>
        mc.after === starter.id ||
        mc.at.partId === starter.id ||
        (mc.realign && typeof mc.realign === 'object' && 'partId' in mc.realign && mc.realign.partId === starter.id)
    ) ||
    (candidateDoc.copyTransforms ?? []).some(tx => tx.partId === starter.id);
  if (referenced) {
    return { document: candidateDoc, ...(warnings && { warnings: [...warnings] }) };
  }

  const nextDoc: CadDocument = {
    ...candidateDoc,
    parts: candidateDoc.parts.filter(p => p.id !== starter.id),
  };
  const nextWarnings = warnings?.filter(w => !(w.code === 'empty-sketch' && w.part === 'Part 1'));
  return {
    document: nextDoc,
    strippedPartName: 'Part 1',
    ...(nextWarnings && { warnings: nextWarnings }),
  };
}
