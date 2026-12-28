import { resolveDrawnPlacements } from './drawnOn';
import { resolvePartPatterns } from './partPatterns';
import type { Vec3 } from './placement';
import { CAD_GEOMETRY_TOLERANCE } from './tolerances';
import type {
  CadDocument,
  CadEntity,
  CadPart,
  CadPointEntity,
  CadSketch,
  CadUsedCurveReference,
  CadUsedPointReference,
  EvaluatedCadPart,
} from './types';
import {
  cadSketchFrame,
  cornerAt,
  curveRolePoint,
  dot,
  filletedArcs,
  fitCirclePolygon,
  kOnPlane,
  localNormal,
  localToWorld,
  onPlane,
  projectArc2D,
  sketchForCut,
} from './usedEdgesMath';
import { evaluateSourceParts, findCutForFeature, resolveFeatureDocument } from './usedEdgesSources';

export { arcKey, cadSketchFrame, circleKey, cornerKey, type CadAnalyticCurve2D } from './usedEdgesMath';
export { cadCornerSources, cadCurveSources, cadEndpointSourceAtWorld } from './usedEdgesSources';

function resolveAnalyticSpec(
  kind: 'circle' | 'arc',
  document: CadDocument,
  part: CadPart,
  used: CadUsedCurveReference,
  evaluated?: EvaluatedCadPart
) {
  let sketch = part.sketch,
    z = used.side === 'top' ? part.thickness : 0,
    underside = false;
  if (kind === 'arc' && used.featureId?.startsWith('fillet:')) {
    const hit = filletedArcs(part).find(item => item.featureId === used.featureId);
    return hit
      ? {
          localCenter: { x: hit.center.x, y: hit.center.y },
          radius: hit.arc.radius,
          startAngle: hit.arc.startAngle,
          endAngle: hit.arc.endAngle,
          z,
          underside,
        }
      : null;
  }
  if (used.featureId?.startsWith('cut:')) {
    const found = findCutForFeature(document, part, used.featureId, used.copyId, evaluated);
    if (!found) return null;
    z = found.z;
    const entry = sketchForCut(part, found.cut.regionId);
    if (!entry || !used.entityId) {
      if (kind === 'circle') {
        const fitted = fitCirclePolygon(found.cut.outline);
        return fitted
          ? { localCenter: { x: fitted.cx, y: fitted.cy }, radius: fitted.r, startAngle: 0, endAngle: 0, z, underside: false }
          : null;
      }
      return null;
    }
    sketch = entry.sketch;
    underside = entry.underside;
  }
  if (!used.entityId) return null;
  const curve = sketch.entities.find(e => e.id === used.entityId);
  if (!curve || curve.type !== kind) return null;
  const center = sketch.entities.find((e): e is CadPointEntity => e.type === 'point' && e.id === curve.centerId);
  if (!center) return null;
  return {
    localCenter: { x: center.x, y: center.y },
    radius: curve.radius,
    startAngle: curve.type === 'arc' ? curve.startAngle : 0,
    endAngle: curve.type === 'arc' ? curve.endAngle : 0,
    z,
    underside,
  };
}

function resolveEvaluatedPointWorld(
  document: CadDocument,
  part: CadPart,
  used: CadUsedPointReference,
  evaluated?: EvaluatedCadPart
): Vec3 | null {
  if (used.pointId && !used.featureId && !used.entityId) return cornerAt(document, part, used.pointId, used.side, used.copyId);
  const zSide = used.side === 'top' ? part.thickness : 0;
  if (used.featureId?.startsWith('fillet:')) {
    const hit = filletedArcs(part).find(item => item.featureId === used.featureId);
    const pt = hit && (used.role === 'center' ? hit.center : used.role === 'end' ? hit.end : hit.start);
    return pt ? localToWorld(document, part, [pt.x, pt.y, zSide], used.copyId) : null;
  }
  if (used.featureId?.startsWith('cut:')) {
    const found = findCutForFeature(document, part, used.featureId, used.copyId, evaluated);
    if (!found) return null;
    const entry = sketchForCut(part, found.cut.regionId);
    if (entry && used.entityId) {
      const pt = used.role
        ? curveRolePoint(entry.sketch, used.entityId, used.role)
        : entry.sketch.entities.find((e): e is CadPointEntity => e.type === 'point' && e.id === used.entityId);
      return pt ? localToWorld(document, part, [entry.underside ? -pt.x : pt.x, pt.y, found.z], used.copyId) : null;
    }
    if (used.role === 'center') {
      const fitted = fitCirclePolygon(found.cut.outline);
      return fitted ? localToWorld(document, part, [fitted.cx, fitted.cy, found.z], used.copyId) : null;
    }
    const poly = found.islandIdx !== undefined ? found.cut.islands[found.islandIdx] : found.cut.outline;
    const pt = used.vertexIndex !== undefined ? poly?.[used.vertexIndex] : undefined;
    return pt ? localToWorld(document, part, [pt.x, pt.y, found.z], used.copyId) : null;
  }
  if (used.featureId?.startsWith('loop:')) {
    const ev = evaluated ?? evaluateSourceParts(document, new Set([part.id])).get(part.id);
    const loops = used.copyId && ev?.copyProfiles?.[used.copyId] ? ev.copyProfiles[used.copyId]!.loops : ev?.loops;
    const pt = used.vertexIndex !== undefined ? loops?.find(l => l.id === used.featureId!.slice(5))?.points[used.vertexIndex] : undefined;
    return pt ? localToWorld(document, part, [pt.x, pt.y, zSide], used.copyId) : null;
  }
  if (used.entityId && used.role) {
    const pt = curveRolePoint(part.sketch, used.entityId, used.role);
    return pt ? localToWorld(document, part, [pt.x, pt.y, zSide], used.copyId) : null;
  }
  return used.pointId ? cornerAt(document, part, used.pointId, used.side, used.copyId) : null;
}

const usedRefHasCopyId = (ref: CadUsedPointReference): boolean =>
  Boolean(ref.copyId || (ref.pierce && (usedRefHasCopyId(ref.pierce.a) || usedRefHasCopyId(ref.pierce.b))));
const usedRefNeedsEval = (ref: CadUsedPointReference): boolean =>
  Boolean(ref.featureId || ref.entityId || (ref.pierce && (usedRefNeedsEval(ref.pierce.a) || usedRefNeedsEval(ref.pierce.b))));
const usedRefPartIds = (ref: CadUsedPointReference): string[] =>
  ref.pierce ? [ref.partId, ...usedRefPartIds(ref.pierce.a), ...usedRefPartIds(ref.pierce.b)] : [ref.partId];

/**
 * A part's sketch with its used points, circles, and arcs where the references they came from are now, so geometry
 * used from another part follows it. A source that's gone leaves the geometry where it was, still fixed.
 */
export function withUsedPoints(document: CadDocument, part: CadPart): CadSketch {
  if (!part.sketch.entities.some(entity => 'used' in entity && !!entity.used)) return part.sketch;
  // Copy placements may still be from before this solver pass; regenerate them before reading a bound vertex or curve.
  if (
    part.sketch.entities.some(
      entity => 'used' in entity && entity.used && (entity.type === 'point' ? usedRefHasCopyId(entity.used) : Boolean(entity.used.copyId))
    )
  )
    document = resolvePartPatterns(resolveDrawnPlacements(document).document);
  const frame = cadSketchFrame(document, part);
  if (!frame) return part.sketch;

  const needsEval = part.sketch.entities.some(
    entity =>
      'used' in entity &&
      entity.used &&
      (entity.type === 'circle' || entity.type === 'arc' || (entity.type === 'point' && usedRefNeedsEval(entity.used)))
  );
  const resolvedDoc = needsEval ? resolveFeatureDocument(document) : document;
  const evaluatedMap = needsEval
    ? evaluateSourceParts(
        resolvedDoc,
        new Set(
          part.sketch.entities.flatMap(entity =>
            'used' in entity && entity.used ? (entity.type === 'point' ? usedRefPartIds(entity.used) : [entity.used.partId]) : []
          )
        )
      )
    : new Map<string, EvaluatedCadPart>();

  let changed = false;
  const entities = part.sketch.entities.map((entity): CadEntity => {
    if (entity.type === 'point' && entity.used) {
      if (entity.used.pierce) {
        const { a, b } = entity.used.pierce;
        const sourceA = resolvedDoc.parts.find(candidate => candidate.id === a.partId);
        const sourceB = resolvedDoc.parts.find(candidate => candidate.id === b.partId);
        const worldA = sourceA && resolveEvaluatedPointWorld(resolvedDoc, sourceA, a, evaluatedMap.get(sourceA.id));
        const worldB = sourceB && resolveEvaluatedPointWorld(resolvedDoc, sourceB, b, evaluatedMap.get(sourceB.id));
        if (!worldA || !worldB) return entity;
        const pA = onPlane(frame, worldA),
          pB = onPlane(frame, worldB);
        if (
          Math.abs(pA.z - pB.z) <= kOnPlane ||
          !(pA.z * pB.z <= kOnPlane * kOnPlane || Math.abs(pA.z) <= kOnPlane || Math.abs(pB.z) <= kOnPlane)
        )
          return entity;
        const t = Math.max(0, Math.min(1, -pA.z / (pB.z - pA.z)));
        const x = pA.x + t * (pB.x - pA.x);
        const y = pA.y + t * (pB.y - pA.y);
        if (Math.abs(x - entity.x) < 1e-9 && Math.abs(y - entity.y) < 1e-9) return entity;
        changed = true;
        return { ...entity, x, y };
      }
      const source = resolvedDoc.parts.find(candidate => candidate.id === entity.used!.partId);
      const at = source && resolveEvaluatedPointWorld(resolvedDoc, source, entity.used, evaluatedMap.get(source.id));
      if (!at) return entity;
      const { x, y } = onPlane(frame, at);
      if (Math.abs(x - entity.x) < 1e-9 && Math.abs(y - entity.y) < 1e-9) return entity;
      changed = true;
      return { ...entity, x, y };
    }
    if ((entity.type === 'circle' || entity.type === 'arc') && entity.used) {
      const source = resolvedDoc.parts.find(candidate => candidate.id === entity.used!.partId);
      const normal = source && localNormal(resolvedDoc, source, entity.used.copyId);
      if (!source || !normal || Math.abs(dot(normal, frame.normal)) < 1 - 1e-4) return entity;
      const spec = resolveAnalyticSpec(entity.type, resolvedDoc, source, entity.used, evaluatedMap.get(source.id));
      if (!spec || !(spec.radius > CAD_GEOMETRY_TOLERANCE)) return entity;
      if (entity.type === 'circle') {
        if (Math.abs(spec.radius - entity.radius) < 1e-9) return entity;
        changed = true;
        return { ...entity, radius: spec.radius };
      }
      const proj = projectArc2D(
        resolvedDoc,
        source,
        frame,
        spec.localCenter,
        spec.radius,
        spec.startAngle,
        spec.endAngle,
        spec.z,
        spec.underside,
        entity.used.copyId
      );
      if (!proj) return entity;
      if (
        Math.abs(proj.r - entity.radius) < 1e-9 &&
        Math.abs(proj.startAngle - entity.startAngle) < 1e-9 &&
        Math.abs(proj.endAngle - entity.endAngle) < 1e-9
      )
        return entity;
      changed = true;
      return { ...entity, radius: proj.r, startAngle: proj.startAngle, endAngle: proj.endAngle };
    }
    return entity;
  });
  return changed ? { ...part.sketch, entities } : part.sketch;
}
