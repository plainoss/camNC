import { thinWallShape } from './thinWall';
import { draftedSolid } from './drafts';
import { withMirrorJoins } from './mirrorJoins';
import { slotIssue } from './slot';
import { linearPatternIssue } from './pattern';
import { constraintEntityIds, entityPointIds, originId } from './document';
import { CAD_DOCUMENT_VERSION } from './types';
import { sketchTargets, validateCadFeatures } from './featureModel';
import type {
  CadArcEntity,
  CadCircleEntity,
  CadDiagnostic,
  CadDocument,
  CadLineEntity,
  CadNurbsEntity,
  CadPart,
  CadPoint,
  CadPointEntity,
  EvaluatedCadLoop,
  EvaluatedCadPart,
} from './types';
import { curveEndpointIds, isNurbsCurve, tessellateCurve } from './curves';
import { curveContacts, isNumericalJoinedEndpointContact } from './curveContacts';
import { pointEquivalence } from './pointEquivalence';

import { CAD_GEOMETRY_TOLERANCE } from './tolerances';
import { dimensionValueError } from './dimensionValues';
import { isOwnedSplineHandle, splineHandleIssue } from './splineHandles';
import { regionProfile } from './regionProfile';
import { withEdgeFillets } from './edgeFillets';
import { cadFolderIssue } from './folderModel';
import { constructionShapeIssue } from './constructionShape';
import { partCutReliefIssue } from './partCutRelief';
import { copyOperationSourceIssue } from './copyOperationSource';
export { CAD_GEOMETRY_TOLERANCE } from './tolerances';
/** Absolute chord error, mm; analytic sketch geometry is retained in the source. */
export const CAD_CHORD_TOLERANCE = 0.01;

export function validateCadDocument(document: CadDocument): CadDiagnostic[] {
  const diagnostics: CadDiagnostic[] = [];
  const ids = new Set<string>();
  const addId = (id: string, partId?: string) => {
    if (!id || ids.has(id))
      diagnostics.push({ code: 'duplicate-id', message: 'Every CAD object needs a unique ID.', severity: 'error', partId });
    ids.add(id);
  };
  addId(document.id);
  const operationIssue = copyOperationSourceIssue(document);
  if (operationIssue) diagnostics.push({ code: 'invalid-copy-operations', message: operationIssue, severity: 'error' });
  for (const move of document.copyTransforms ?? []) addId(move.id, move.partId);
  if (document.version !== CAD_DOCUMENT_VERSION || !Number.isSafeInteger(document.revision) || document.revision < 0)
    diagnostics.push({ code: 'invalid-document', message: 'Unsupported or invalid CAD document.', severity: 'error' });
  if (!document.parts.length) diagnostics.push({ code: 'no-parts', message: 'Add a part before preparing a cut.', severity: 'error' });
  const constructionIssue = constructionShapeIssue(document.constructions);
  if (constructionIssue) diagnostics.push({ code: 'invalid-construction', message: constructionIssue, severity: 'error' });
  const folderIssue = cadFolderIssue(document);
  if (folderIssue) diagnostics.push({ code: 'invalid-folder', message: folderIssue, severity: 'error' });
  for (const step of document.partCuts ?? []) {
    const issue = partCutReliefIssue(step.cornerRelief);
    if (issue) diagnostics.push({ code: 'invalid-part-cut-relief', message: issue, severity: 'error' });
  }
  for (const folder of document.folders ?? []) addId(folder.id);
  if (!constructionIssue)
    for (const plan of document.constructions ?? []) {
      addId(plan.id);
      for (const connection of plan.connections) addId(connection.id);
      for (const hardware of plan.hardware) addId(hardware.id);
    }
  for (const owner of document.parts) {
    addId(owner.id, owner.id);
    diagnostics.push(...validateCadFeatures(owner));
    for (const feature of owner.features ?? []) addId(feature.id, owner.id);
  }
  for (const part of document.parts.flatMap(sketchTargets)) {
    addId(part.sketch.id, part.id);
    const error = (code: string, message: string, entityIds?: string[], constraintIds?: string[]) =>
      diagnostics.push({ code, message, severity: 'error', partId: part.id, entityIds, constraintIds });
    if (!Number.isFinite(part.thickness) || part.thickness <= 0) error('invalid-thickness', 'Part thickness must be greater than zero.');
    const entities = new Map(part.sketch.entities.map(e => [e.id, e]));
    const equivalent = pointEquivalence(part.sketch.constraints);
    const origin = entities.get(originId(part.sketch));
    if (!origin || origin.type !== 'point' || !origin.fixed || origin.x !== 0 || origin.y !== 0)
      error('invalid-origin', 'The sketch origin must stay fixed at 0, 0.');
    for (const e of part.sketch.entities) {
      addId(e.id, part.id);
      const ownershipIssue = splineHandleIssue(e, entities);
      if (ownershipIssue) error('invalid-spline-handle', ownershipIssue, [e.id]);
      if (entityPointIds(e).some(id => entities.get(id)?.type !== 'point'))
        error('missing-point', 'A curve references a missing sketch point.', [e.id]);
      if (e.type === 'point') {
        if (![e.x, e.y].every(Number.isFinite)) error('invalid-coordinate', 'Sketch coordinates must be finite numbers.', [e.id]);
      } else if (e.type === 'circle' || e.type === 'arc') {
        if (!Number.isFinite(e.radius) || e.radius <= CAD_GEOMETRY_TOLERANCE)
          error('invalid-radius', 'Circle and arc radii must be greater than zero.', [e.id]);
        if (e.type === 'arc' && (![e.startAngle, e.endAngle].every(Number.isFinite) || Math.abs(e.endAngle - e.startAngle) < 1e-9))
          error('invalid-arc', 'An arc needs distinct finite start and end angles.', [e.id]);
      }
      if (e.type === 'line') {
        const a = entities.get(e.startId),
          b = entities.get(e.endId);
        // A sketch extruded by the regions picked in it can hold a line collapsed to a point, as by a dimension of zero:
        // it bounds no region, and the extrude that wanted one says so.
        if (
          !part.regions &&
          !isOwnedSplineHandle(e) &&
          a?.type === 'point' &&
          b?.type === 'point' &&
          distance(a, b) < CAD_GEOMETRY_TOLERANCE
        )
          error('zero-length', 'Remove or redraw this zero-length line.', [e.id]);
      }
      if (e.type === 'ellipse' && (!Number.isFinite(e.radius) || e.radius <= CAD_GEOMETRY_TOLERANCE))
        error('invalid-ellipse', 'Ellipse radii must be greater than zero.', [e.id]);
      if (isNurbsCurve(e)) {
        if (e.type === 'conic' && (!Number.isFinite(e.rho) || e.rho <= 0 || e.rho >= 1))
          error('invalid-conic', 'Conic rho must be between zero and one.', [e.id]);
        if (
          e.type === 'bezier' &&
          (e.controlPointIds.length < 2 ||
            e.controlPointIds.length > 16 ||
            e.startId !== e.controlPointIds[0] ||
            e.endId !== e.controlPointIds.at(-1))
        )
          error('invalid-bezier', 'A Bézier curve needs 2–16 ordered controls including its endpoints.', [e.id]);
        if (e.type === 'spline') {
          const count = e.controlPointIds.length + (e.closed ? 3 : 0);
          if (
            !Number.isInteger(e.degree) ||
            e.degree < 1 ||
            e.degree > 3 ||
            (e.closed && e.degree !== 3) ||
            count <= e.degree ||
            // Exact subdivision repeats span knots and may retain every original fit plus two cut endpoints.
            e.controlPointIds.length > 384 ||
            new Set(e.controlPointIds).size !== e.controlPointIds.length ||
            e.weights.length !== e.controlPointIds.length ||
            e.weights.some(w => !Number.isFinite(w) || w <= 0) ||
            e.knots.length !== count + e.degree + 1 ||
            e.knots.some((k, i) => !Number.isFinite(k) || (i > 0 && k < e.knots[i - 1]!)) ||
            !(e.knots[count]! > e.knots[e.degree]!) ||
            e.fitPointIds.length < (e.closed ? 3 : 2) ||
            e.fitPointIds.length > 66 ||
            e.fitPointIds.length !== e.fitParameters.length ||
            e.fitParameters.some((t, i) => !Number.isFinite(t) || t < 0 || t > 1 || (i > 0 && t <= e.fitParameters[i - 1]!)) ||
            e.startId !== e.fitPointIds[0] ||
            e.endId !== (e.closed ? e.fitPointIds[0] : e.fitPointIds.at(-1)) ||
            (!e.closed && (e.controlPointIds[0] !== e.startId || e.controlPointIds.at(-1) !== e.endId))
          )
            error('invalid-spline', 'The spline basis, fit points, and controls must form a valid editable curve.', [e.id]);
        }
        if (
          !entityPointIds(e).some(id => entities.get(id)?.type !== 'point') &&
          !diagnostics.some(d => d.entityIds?.includes(e.id) && d.severity === 'error')
        ) {
          try {
            const points = new Map(part.sketch.entities.filter((p): p is CadPointEntity => p.type === 'point').map(p => [p.id, p]));
            const path = tessellateCurve(e, points);
            if (
              path.some(p => !Number.isFinite(p.x) || !Number.isFinite(p.y)) ||
              path.every(p => distance(p, path[0]!) <= CAD_GEOMETRY_TOLERANCE)
            )
              error('degenerate-curve', 'A curve needs distinct finite geometry.', [e.id]);
          } catch {
            error('invalid-curve', 'The curve cannot be evaluated safely.', [e.id]);
          }
        }
      }
    }
    for (const c of part.sketch.constraints) {
      addId(c.id, part.id);
      if (c.type === 'offset' && (!Array.isArray(c.members) || !c.members.length || c.members.some(member => !member))) {
        error('invalid-reference', 'An offset needs source and copied geometry.', undefined, [c.id]);
        continue;
      }
      if (c.type === 'regularPolygon' && !Array.isArray(c.edgeIds)) {
        error('invalid-reference', 'A regular polygon needs its edge list.', undefined, [c.id]);
        continue;
      }
      const dependencies = constraintEntityIds(c);
      if (dependencies.some(id => !entities.has(id))) {
        error('missing-reference', 'A constraint references deleted geometry.', undefined, [c.id]);
        continue;
      }
      // A line-derived dimension still measures its two points; its line is a deletion dependency.
      const refs = ('pointAId' in c ? [c.pointAId, c.pointBId] : dependencies).map(id => entities.get(id));
      if ('sourceEntityId' in c && c.sourceEntityId !== undefined) {
        const source = entities.get(c.sourceEntityId);
        const attached = (pointId: string) =>
          source?.type === 'line' &&
          (source.startId === pointId ||
            source.endId === pointId ||
            part.sketch.constraints.some(
              relation => relation.type === 'pointOnLine' && relation.pointId === pointId && relation.entityId === source.id
            ));
        if (source?.type !== 'line' || c.pointAId === c.pointBId || !attached(c.pointAId) || !attached(c.pointBId))
          error('invalid-reference', 'A line dimension must reference points attached to its source line.', [c.sourceEntityId], [c.id]);
      }
      if ('expression' in c && c.expression !== undefined && (!('value' in c) || typeof c.expression !== 'string'))
        error('invalid-dimension', 'A dimension expression must be text.', undefined, [c.id]);
      if ('driven' in c && c.driven !== undefined && (!('value' in c) || typeof c.driven !== 'boolean'))
        error('invalid-dimension', 'Only numeric dimensions may have a boolean driven flag.', undefined, [c.id]);
      if ('value' in c) {
        const message = dimensionValueError(c, c.value);
        if (message) error('invalid-dimension', message, undefined, [c.id]);
      }
      if (c.type === 'symmetricCurves') {
        const a = entities.get(c.entityAId),
          b = entities.get(c.entityBId);
        const compatible =
          (a?.type === 'line' && b?.type === 'line') ||
          (['circle', 'arc'].includes(a?.type ?? '') && ['circle', 'arc'].includes(b?.type ?? '')) ||
          (a?.type === 'ellipse' && b?.type === 'ellipse');
        if (
          !compatible ||
          entities.get(c.lineId)?.type !== 'line' ||
          c.entityAId === c.entityBId ||
          [c.entityAId, c.entityBId].includes(c.lineId) ||
          (c.focusSign !== undefined && c.focusSign !== 1 && c.focusSign !== -1)
        )
          error('invalid-reference', 'Curve symmetry needs a separate line and compatible curves.', undefined, [c.id]);
      }
      if (c.type === 'symmetricPoints') {
        if (
          entities.get(c.pointAId)?.type !== 'point' ||
          entities.get(c.pointBId)?.type !== 'point' ||
          entities.get(c.lineId)?.type !== 'line'
        )
          error('invalid-reference', 'Point symmetry needs two points and a mirror line.', undefined, [c.id]);
      }
      if (c.type === 'regularPolygon') {
        if (
          !['inscribed', 'circumscribed'].includes(c.mode) ||
          !Array.isArray(c.edgeIds) ||
          c.edgeIds.length < 3 ||
          c.edgeIds.length > 50 ||
          new Set(c.edgeIds).size !== c.edgeIds.length ||
          entities.get(c.circleId)?.type !== 'circle' ||
          c.edgeIds.some(id => entities.get(id)?.type !== 'line')
        )
          error('invalid-reference', 'A regular polygon needs a circle and three to fifty distinct edges.', undefined, [c.id]);
      }
      if (c.type === 'slot') {
        const issue = slotIssue(part.sketch, c);
        if (issue) diagnostics.push({ code: 'invalid-slot', message: issue, severity: 'error', partId: part.id, constraintIds: [c.id] });
      }
      if (c.type === 'linearPattern' || c.type === 'circularPattern') {
        const issue = linearPatternIssue(part.sketch, c);
        if (issue) error('invalid-pattern', issue, undefined, [c.id]);
      }
      if (c.type === 'offset') {
        const sources = new Set(c.members.map(member => member.sourceId));
        const targets = new Set<string>();
        for (const member of c.members) {
          const source = entities.get(member.sourceId);
          const target = entities.get(member.targetId);
          const isLegacy = member.kind === 'line' || member.kind === 'circle' || member.kind === 'arc';
          const isRational = member.kind === 'ellipse' || member.kind === 'conic' || member.kind === 'bezier' || member.kind === 'spline';
          const rationalClosed = member.kind === 'ellipse' || (source?.type === 'spline' && !!source.closed);
          const validLegacy =
            isLegacy &&
            source?.type === member.kind &&
            target?.type === member.kind &&
            (member.kind === 'circle' || ('endpoints' in member && typeof member.endpoints === 'boolean'));
          const validRational =
            isRational &&
            source?.type === member.kind &&
            target?.type === 'spline' &&
            (rationalClosed
              ? !!target.closed &&
                (!('endpoints' in member) || member.endpoints === undefined) &&
                (!('openEnd' in member) || member.openEnd === undefined)
              : !target.closed &&
                'endpoints' in member &&
                typeof member.endpoints === 'boolean' &&
                (member.openEnd === undefined || member.openEnd === 'start' || member.openEnd === 'end'));
          if (
            (!validLegacy && !validRational) ||
            (member.side !== 1 && member.side !== -1) ||
            sources.has(member.targetId) ||
            targets.has(member.targetId)
          )
            error('invalid-reference', 'An offset needs distinct matching source and copied curves with a valid side.', undefined, [c.id]);
          targets.add(member.targetId);
        }
      }
      const pointTypes = [
        'coincident',
        'horizontalPoints',
        'verticalPoints',
        'distance',
        'distanceX',
        'distanceY',
        'positionX',
        'positionY',
      ];
      const lineTypes = ['horizontal', 'vertical', 'parallel', 'perpendicular', 'angle', 'lineLineDistance'];
      if (pointTypes.includes(c.type) && refs.some(e => e?.type !== 'point'))
        error('invalid-reference', 'This constraint requires sketch points.', undefined, [c.id]);
      if (lineTypes.includes(c.type) && refs.some(e => e?.type !== 'line'))
        error('invalid-reference', 'This constraint requires lines.', undefined, [c.id]);
      if (
        c.type === 'pointOnLine' ||
        c.type === 'pointOnCircle' ||
        c.type === 'pointOnCurve' ||
        c.type === 'midpoint' ||
        c.type === 'pointLineDistance' ||
        c.type === 'pointArcDistance'
      ) {
        if (entities.get(c.pointId)?.type !== 'point')
          error('invalid-reference', 'This constraint requires a sketch point.', undefined, [c.id]);
        const curve = entities.get(c.entityId);
        if ((c.type === 'pointOnLine' || c.type === 'midpoint' || c.type === 'pointLineDistance') && curve?.type !== 'line')
          error('invalid-reference', 'This point constraint requires a line.', undefined, [c.id]);
        if ((c.type === 'pointOnCircle' || c.type === 'pointArcDistance') && curve?.type !== 'circle' && curve?.type !== 'arc')
          error('invalid-reference', 'This point constraint requires a circle or arc.', undefined, [c.id]);
        if (
          c.type === 'pointOnCurve' &&
          (!curve ||
            !isNurbsCurve(curve) ||
            (curve.type === 'ellipse' && c.parameterFixed) ||
            !Number.isFinite(c.parameter) ||
            c.parameter < 0 ||
            c.parameter > 1)
        )
          error(
            'invalid-reference',
            'This point constraint requires a supported curve and a parameter between zero and one. Fixed parameters are unsupported on ellipses.',
            undefined,
            [c.id]
          );
      }
      if ((c.type === 'radius' || c.type === 'diameter') && refs[0]?.type !== 'circle' && refs[0]?.type !== 'arc')
        error('invalid-reference', 'This dimension requires a circle or arc.', undefined, [c.id]);
      if ((c.type === 'pointArcDistance' || c.type === 'lineCircleDistance') && c.side !== 'inside' && c.side !== 'outside')
        error('invalid-dimension', 'A circular distance needs its inside or outside branch.', undefined, [c.id]);
      if (c.type === 'lineCircleDistance' && (refs[0]?.type !== 'line' || (refs[1]?.type !== 'circle' && refs[1]?.type !== 'arc')))
        error('invalid-reference', 'This dimension requires a line and a circular curve.', undefined, [c.id]);
      if (
        (c.type === 'pointArcDistance' || c.type === 'lineCircleDistance') &&
        ((c.radiusSide !== undefined && c.radiusSide !== 'near' && c.radiusSide !== 'far') ||
          (c.radiusSide === 'far' && c.side === 'inside'))
      )
        error('invalid-dimension', 'A circular distance needs a valid witness side.', undefined, [c.id]);
      if (
        c.type === 'circleCircleDistance' &&
        (refs.some(e => e?.type !== 'circle' && e?.type !== 'arc') ||
          ![c.radiusASign, c.radiusBSign, c.direction].every(value => value === 1 || value === -1))
      )
        error('invalid-reference', 'A circular pair dimension needs two circular curves and valid witness directions.', undefined, [c.id]);
      if (
        c.type === 'angle' &&
        ((c.orientation !== undefined && c.orientation !== 1 && c.orientation !== -1) ||
          [c.reversedA, c.reversedB].some(value => value !== undefined && typeof value !== 'boolean'))
      )
        error('invalid-dimension', 'An angular dimension needs valid ray directions.', undefined, [c.id]);
      if (c.type === 'equal' && !(refs.every(e => e?.type === 'line') || refs.every(e => e?.type === 'circle' || e?.type === 'arc')))
        error('invalid-reference', 'Equal needs two lines or two circular curves.', undefined, [c.id]);
      if (c.type === 'tangent' && (refs.some(e => e?.type === 'point') || refs.every(e => e?.type === 'line')))
        error('invalid-reference', 'Tangent needs two curves, including at least one curved entity.', undefined, [c.id]);
      if (c.type === 'tangent' && refs.some(e => e && isNurbsCurve(e))) {
        const [a, b] = refs;
        if (!a || !b || !equivalent.match(curveEndpointIds(a), curveEndpointIds(b)))
          error('invalid-reference', 'Spline, Bézier, and conic tangency requires a shared endpoint.', undefined, [c.id]);
      }
      if (c.type === 'normal') {
        const a = entities.get(c.entityAId);
        const b = entities.get(c.entityBId);
        if (!a || !b || a.type === 'point' || b.type === 'point' || a.id === b.id) {
          error('invalid-reference', 'Normal requires two distinct curves.', undefined, [c.id]);
        } else if (c.pointId !== undefined) {
          const pt = entities.get(c.pointId);
          const attached = (curve: typeof a) =>
            curveEndpointIds(curve).some(id => equivalent.equivalent(id, c.pointId!)) ||
            (curve.type === 'spline' && curve.fitPointIds.some(id => equivalent.equivalent(id, c.pointId!))) ||
            part.sketch.constraints.some(
              rel =>
                (rel.type === 'pointOnLine' || rel.type === 'pointOnCircle' || rel.type === 'pointOnCurve' || rel.type === 'midpoint') &&
                rel.entityId === curve.id &&
                equivalent.equivalent(rel.pointId, c.pointId!)
            );
          if (pt?.type !== 'point' || !attached(a) || !attached(b)) {
            error('invalid-reference', 'Normal requires its contact point to be attached to both curves.', undefined, [c.id]);
          }
        } else if (!equivalent.match(curveEndpointIds(a), curveEndpointIds(b))) {
          error('invalid-reference', 'Normal requires a shared endpoint or contact point.', undefined, [c.id]);
        }
      }
    }
  }
  return diagnostics;
}

const distance = (a: CadPoint, b: CadPoint) => Math.hypot(b.x - a.x, b.y - a.y);
const cross = (a: CadPoint, b: CadPoint, c: CadPoint) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
export function polygonArea(points: CadPoint[]): number {
  return (
    points.reduce((sum, p, i) => {
      const q = points[(i + 1) % points.length]!;
      return sum + p.x * q.y - q.x * p.y;
    }, 0) / 2
  );
}

/** Whether two segments touch or cross, within the geometry tolerance. */
export function segmentsMeet(a: CadPoint, b: CadPoint, c: CadPoint, d: CadPoint): boolean {
  const eps = CAD_GEOMETRY_TOLERANCE;
  if (
    Math.max(a.x, b.x) + eps < Math.min(c.x, d.x) ||
    Math.max(c.x, d.x) + eps < Math.min(a.x, b.x) ||
    Math.max(a.y, b.y) + eps < Math.min(c.y, d.y) ||
    Math.max(c.y, d.y) + eps < Math.min(a.y, b.y)
  )
    return false;
  const ab = Math.hypot(b.x - a.x, b.y - a.y);
  const cd = Math.hypot(d.x - c.x, d.y - c.y);
  const e = eps * Math.max(1, ab, cd);
  const o1 = cross(a, b, c),
    o2 = cross(a, b, d),
    o3 = cross(c, d, a),
    o4 = cross(c, d, b);
  return !((o1 > e && o2 > e) || (o1 < -e && o2 < -e) || (o3 > e && o4 > e) || (o3 < -e && o4 < -e));
}

function selfIntersects(points: CadPoint[]): boolean {
  for (let i = 0; i < points.length; i++)
    for (let j = i + 1; j < points.length; j++) {
      if (j === i + 1 || (i === 0 && j === points.length - 1)) continue;
      if (segmentsMeet(points[i]!, points[(i + 1) % points.length]!, points[j]!, points[(j + 1) % points.length]!)) return true;
    }
  return false;
}

export function pointInPolygon(point: CadPoint, polygon: CadPoint[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i]!,
      b = polygon[j]!;
    if (a.y > point.y !== b.y > point.y && point.x < ((b.x - a.x) * (point.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

function loopsMeet(a: CadPoint[], b: CadPoint[]): boolean {
  for (let i = 0; i < a.length; i++)
    for (let j = 0; j < b.length; j++) {
      if (segmentsMeet(a[i]!, a[(i + 1) % a.length]!, b[j]!, b[(j + 1) % b.length]!)) return true;
    }
  return false;
}

const twoPi = Math.PI * 2;
function arcSweep(start: number, end: number): number {
  const sweep = (((end - start) % twoPi) + twoPi) % twoPi;
  return sweep < 1e-10 ? twoPi : sweep;
}
function circularSegments(radius: number, sweep: number): number {
  const step = 2 * Math.acos(Math.max(-1, 1 - CAD_CHORD_TOLERANCE / radius));
  return Math.max(4, Math.min(4096, Math.ceil(sweep / step)));
}

type Curve = CadLineEntity | CadCircleEntity | CadArcEntity | CadNurbsEntity;
function curveEndpoints(curve: Curve, points: Map<string, CadPointEntity>): CadPoint[] {
  return curveEndpointIds(curve).map(id => points.get(id)!);
}
export function tessellateArc(arc: CadArcEntity, center: CadPoint): CadPoint[] {
  const sweep = arcSweep(arc.startAngle, arc.endAngle);
  const count = circularSegments(arc.radius, sweep);
  return Array.from({ length: count + 1 }, (_, i) => {
    const angle = arc.startAngle + (sweep * i) / count;
    return { x: center.x + arc.radius * Math.cos(angle), y: center.y + arc.radius * Math.sin(angle) };
  });
}

/** Solve-independent profile evaluation. Invalid contours are never partially handed to CAM. */
/** The line a thin board is drawn as, in its sketch, or why there isn't one. */
export function cadThinLine(part: CadPart): { a: CadPoint; b: CadPoint; id: string } | { error: string } {
  const curves = part.sketch.entities.filter(e => e.type !== 'point' && !e.construction);
  const line = curves[0];
  if (curves.length !== 1 || line?.type !== 'line') return { error: 'Draw one straight line where the board’s edge sits.' };
  const at = (id: string) => part.sketch.entities.find((e): e is CadPointEntity => e.type === 'point' && e.id === id);
  const a = at(line.startId),
    b = at(line.endId);
  if (!a || !b || distance(a, b) < CAD_GEOMETRY_TOLERANCE) return { error: 'The board’s line needs some length.' };
  return { a, b, id: line.id };
}

export function evaluateCadPart(part: CadPart): { part?: EvaluatedCadPart; diagnostics: CadDiagnostic[] } {
  // A Revolve: the profile as it is, turned about its axis line.
  if (part.revolve) {
    const { revolve, ...plain } = part;
    // Nothing picked yet, it says what it needs on its row.
    if (part.regions && !part.regions.length)
      return {
        diagnostics: [
          { code: 'revolve', severity: 'error', partId: part.id, message: `${part.name}: Select faces or sketch regions to revolve.` },
        ],
      };
    const made = evaluateCadPart(plain);
    if (!made.part) return made;
    // A Revolve that can't be made makes nothing, rather than its profile extruded.
    const fail = (message: string) => ({
      diagnostics: [
        ...made.diagnostics,
        { code: 'revolve', severity: 'error' as const, partId: part.id, message: `${part.name}: ${message}` },
      ],
    });
    const line = part.sketch.entities.find(entity => entity.id === revolve.axis);
    const at = (id: string) => part.sketch.entities.find(entity => entity.id === id) as CadPoint | undefined;
    // A part's edge as the axis comes as worked out where the sketch is; a sketch line as drawn.
    const a = revolve.axisEdge ? revolve.axisLine?.a : line?.type === 'line' ? at(line.startId) : undefined,
      b = revolve.axisEdge ? revolve.axisLine?.b : line?.type === 'line' ? at(line.endId) : undefined;
    if (revolve.axisEdge && (!a || !b)) return fail('Its revolve axis must be an edge lying in the sketch’s plane.');
    if (!a || !b) return fail(revolve.axis ? 'Its revolve axis is gone.' : 'Select a revolve axis.');
    // An angle goes round as far as it says modulo a full turn, and none at all is all the way round, as the reference
    // takes them.
    const turned = ((revolve.degrees % 360) + 360) % 360 || 360;
    const degrees = revolve.type === 'full' ? 360 : turned;
    const axis = { origin: { x: a.x, y: a.y }, direction: { x: b.x - a.x, y: b.y - a.y } };
    // A profile reaching across the axis would turn through itself.
    const length = Math.hypot(axis.direction.x, axis.direction.y);
    const side = (p: CadPoint) => ((p.x - a.x) * axis.direction.y - (p.y - a.y) * axis.direction.x) / length;
    const sides = [made.part.outline, ...made.part.holes].flat().map(side);
    if (sides.some(value => value > 1e-6) && sides.some(value => value < -1e-6))
      return fail('Revolve would create self-intersecting part.');
    return {
      ...made,
      part: {
        ...made.part,
        revolve: {
          axis,
          degrees,
          startDegrees: revolve.type === 'symmetric' ? -degrees / 2 : 0,
          // The kernel turns toward the sketch's normal; the reference turns the right-hand way about the axis line, from
          // its start to its end, which is the other way.
          opposite: !revolve.opposite,
        },
      },
    };
  }
  // Extruded at a slant, or drafted: the profile as it is, swept along the slant to its height, then drafted.
  const drafted = part.drafts?.some(draft => !draft.suppressed);
  if (part.slant || drafted) {
    const { slant, direction: _direction, drafts: _drafts, ...square } = part;
    const made = evaluateCadPart(square);
    if (!made.part) return made;
    const shape = slant ? { ...made.part, slant, thickness: slant[2] } : made.part;
    if (!drafted) return { ...made, part: shape };
    const solid = draftedSolid(part, shape);
    if ('problem' in solid) return { ...made, part: shape, diagnostics: [...made.diagnostics, solid.problem] };
    return { ...made, part: { ...shape, convex: solid.planes } };
  }
  // Mirror › Add steps come after everything else on the part: what's made, rounded, is joined with its mirror image.
  if (part.mirrorJoins?.length) {
    const { mirrorJoins: _joins, ...plain } = part;
    return withMirrorJoins(part, evaluateCadPart(plain));
  }
  // Fillet steps round the part's corners where it's made, leaving its sketch as drawn.
  if (part.fillets?.length) {
    const filleted = withEdgeFillets(part);
    const made = evaluateCadPart(filleted.part);
    return { ...made, diagnostics: [...filleted.diagnostics, ...made.diagnostics] };
  }
  if (part.thin) {
    // A thin board, flat as it's cut: as long as its line and as wide as its depth.
    const line = cadThinLine(part);
    if ('error' in line) return { diagnostics: [{ code: 'thin-profile', message: line.error, severity: 'error', partId: part.id }] };
    const length = distance(line.a, line.b),
      depth = part.thin.depth;
    const outline = [
      { x: 0, y: 0 },
      { x: length, y: 0 },
      { x: length, y: depth },
      { x: 0, y: depth },
    ];
    return {
      part: {
        partId: part.id,
        name: part.name,
        thickness: part.thickness,
        outline,
        holes: [],
        loops: [{ id: `${part.id}:profile:${line.id}`, entityIds: [line.id], points: outline, kind: 'outer' }],
      },
      diagnostics: [],
    };
  }
  if (part.regions) {
    const made = regionProfile(part as CadPart & { regions: string[] });
    if (!part.thinWall || !made.part) return made;
    const walled = thinWallShape(part, made.part);
    return { part: walled.part, diagnostics: [...made.diagnostics, ...walled.diagnostics] };
  }
  const diagnostics: CadDiagnostic[] = [];
  const error = (code: string, message: string, entityIds?: string[]) =>
    diagnostics.push({ code, message, severity: 'error', partId: part.id, entityIds });
  const points = new Map(part.sketch.entities.filter((e): e is CadPointEntity => e.type === 'point').map(p => [p.id, p]));
  const equivalent = pointEquivalence(part.sketch.constraints);
  const curves = part.sketch.entities.filter(e => e.type !== 'point' && !e.construction);
  const loops: EvaluatedCadLoop[] = [];
  const loopId = (ids: string[]) => `${part.id}:profile:${[...ids].sort().join(':')}`;
  const point = (id: string) => points.get(id);
  type Edge = { id: string; a: number; b: number; points: CadPoint[] };
  const nodes: CadPoint[] = [];
  const node = (p: CadPoint) => {
    const index = nodes.findIndex(n => distance(n, p) < CAD_GEOMETRY_TOLERANCE);
    if (index >= 0) return index;
    nodes.push(p);
    return nodes.length - 1;
  };
  const edges: Edge[] = [];
  for (const e of curves) {
    if (e.type === 'circle') {
      const center = point(e.centerId);
      if (!center) {
        error('missing-point', 'A circle is missing its center.', [e.id]);
        continue;
      }
      const count = 4 * Math.ceil(Math.max(24, circularSegments(e.radius, twoPi)) / 4);
      const polygon = Array.from({ length: count }, (_, i) => ({
        x: center.x + e.radius * Math.cos((i * twoPi) / count),
        y: center.y + e.radius * Math.sin((i * twoPi) / count),
      }));
      loops.push({ id: loopId([e.id]), entityIds: [e.id], points: polygon, kind: 'hole' });
    } else if (isNurbsCurve(e)) {
      try {
        const path = tessellateCurve(e, points, CAD_CHORD_TOLERANCE);
        if (e.type === 'ellipse' || (e.type === 'spline' && e.closed)) {
          if (distance(path[0]!, path.at(-1)!) > CAD_GEOMETRY_TOLERANCE) {
            error('invalid-curve', 'A closed spline must meet its start.', [e.id]);
            continue;
          }
          loops.push({ id: loopId([e.id]), entityIds: [e.id], points: path.slice(0, -1), kind: 'hole' });
        } else {
          const a = point(e.startId),
            b = point(e.endId);
          if (!a || !b || distance(path[0]!, a) > CAD_GEOMETRY_TOLERANCE || distance(path.at(-1)!, b) > CAD_GEOMETRY_TOLERANCE) {
            error('invalid-curve-endpoints', 'Solve the curve so its endpoints match the source points.', [e.id]);
            continue;
          }
          path[0] = a;
          path[path.length - 1] = b;
          edges.push({ id: e.id, a: node(a), b: node(b), points: path });
        }
      } catch {
        error('invalid-curve', 'This curve cannot be exported at the required accuracy.', [e.id]);
      }
    } else if (e.type === 'line' || e.type === 'arc') {
      const a = point(e.startId),
        b = point(e.endId);
      if (!a || !b) {
        error('missing-point', 'A curve is missing an endpoint.', [e.id]);
        continue;
      }
      if (distance(a, b) < CAD_GEOMETRY_TOLERANCE) {
        error('zero-length', 'A cut curve has coincident endpoints.', [e.id]);
        continue;
      }
      if (e.type === 'arc') {
        const center = point(e.centerId);
        if (!center) {
          error('missing-point', 'An arc is missing its center.', [e.id]);
          continue;
        }
        const path = tessellateArc(e, center);
        if (distance(path[0]!, a) > CAD_GEOMETRY_TOLERANCE || distance(path[path.length - 1]!, b) > CAD_GEOMETRY_TOLERANCE) {
          error('invalid-arc-endpoints', 'Solve the arc so its endpoints lie on the circular curve.', [e.id]);
          continue;
        }
        // Use the common solved endpoints exactly so tessellation cannot open a loop.
        path[0] = a;
        path[path.length - 1] = b;
        edges.push({ id: e.id, a: node(a), b: node(b), points: path });
      } else edges.push({ id: e.id, a: node(a), b: node(b), points: [a, b] });
    }
  }
  const adjacency = new Map<number, Edge[]>();
  for (const e of edges) for (const n of [e.a, e.b]) adjacency.set(n, [...(adjacency.get(n) ?? []), e]);
  for (const es of adjacency.values())
    if (es.length !== 2)
      error(
        es.length < 2 ? 'open-profile' : 'ambiguous-profile',
        es.length < 2 ? 'Close every cut contour before preparing CAM.' : 'Cut contours cannot branch or touch at a vertex.',
        es.map(e => e.id)
      );
  const analyticCurves = curves.filter((e): e is Curve => e.type !== 'point');
  if (!diagnostics.length)
    for (let i = 0; i < analyticCurves.length; i++)
      for (let j = i + 1; j < analyticCurves.length; j++) {
        const a = analyticCurves[i]!,
          b = analyticCurves[j]!;
        // Polygon topology below classifies line-only self-intersections.
        if (a.type === 'line' && b.type === 'line') continue;
        const aEnds = curveEndpoints(a, points),
          bEnds = curveEndpoints(b, points);
        let contacts: CadPoint[];
        let overlap = false;
        try {
          const result = curveContacts(a, b, points, CAD_GEOMETRY_TOLERANCE);
          contacts = result.points;
          overlap = result.overlap;
        } catch {
          error('curve-complexity', 'These curves need simpler geometry before safe cutting.', [a.id, b.id]);
          continue;
        }
        const illegal = contacts.some(
          p =>
            !(
              aEnds.some(end => distance(end, p) < CAD_GEOMETRY_TOLERANCE) && bEnds.some(end => distance(end, p) < CAD_GEOMETRY_TOLERANCE)
            ) && !isNumericalJoinedEndpointContact(a, b, p, points, equivalent, CAD_GEOMETRY_TOLERANCE)
        );
        if (illegal || overlap)
          error('intersecting-profiles', 'Cut curves cannot cross or touch except at their joined endpoints.', [a.id, b.id]);
      }
  if (diagnostics.length) return { diagnostics };
  const unused = new Set(edges.map(e => e.id));
  for (const seed of edges) {
    if (!unused.has(seed.id)) continue;
    const polygon: CadPoint[] = [];
    const ids: string[] = [];
    let edge = seed,
      currentNode = seed.a;
    while (unused.has(edge.id)) {
      unused.delete(edge.id);
      ids.push(edge.id);
      const forward = edge.a === currentNode;
      const path = forward ? edge.points : [...edge.points].reverse();
      polygon.push(...path.slice(0, -1));
      currentNode = forward ? edge.b : edge.a;
      if (currentNode === seed.a) break;
      const next = adjacency.get(currentNode)?.find(candidate => unused.has(candidate.id));
      if (!next) {
        error('open-profile', 'This contour is not closed.', ids);
        break;
      }
      edge = next;
    }
    loops.push({ id: loopId(ids), entityIds: ids, points: polygon, kind: 'hole' });
  }
  if (!loops.length) error('empty-sketch', 'Draw a closed profile to create this flat part.');
  for (const loop of loops) {
    if (loop.points.length < 3 || Math.abs(polygonArea(loop.points)) < CAD_GEOMETRY_TOLERANCE)
      error('degenerate-profile', 'A cut contour needs a nonzero enclosed area.', loop.entityIds);
    if (selfIntersects(loop.points)) error('self-intersection', 'A cut contour crosses or touches itself.', loop.entityIds);
  }
  for (let i = 0; i < loops.length; i++)
    for (let j = i + 1; j < loops.length; j++) {
      if (loopsMeet(loops[i]!.points, loops[j]!.points))
        error('intersecting-profiles', 'Cut contours cannot cross or touch.', [...loops[i]!.entityIds, ...loops[j]!.entityIds]);
    }
  const sorted = [...loops].sort((a, b) => Math.abs(polygonArea(b.points)) - Math.abs(polygonArea(a.points)));
  const outer = sorted[0];
  if (outer) {
    outer.kind = 'outer';
    for (const hole of sorted.slice(1)) {
      if (!pointInPolygon(hole.points[0]!, outer.points))
        error('disconnected-profile', 'Use a separate part for each disconnected outline.', hole.entityIds);
      for (const other of sorted.slice(1))
        if (other !== hole && pointInPolygon(hole.points[0]!, other.points))
          error('nested-island', 'Nested solid islands need a separate part.', hole.entityIds);
    }
  }
  if (diagnostics.length || !outer) return { diagnostics };
  for (const loop of sorted) {
    const shouldBePositive = loop.kind === 'outer';
    if (polygonArea(loop.points) > 0 !== shouldBePositive) loop.points.reverse();
  }
  return {
    part: {
      partId: part.id,
      name: part.name,
      thickness: part.thickness,
      outline: outer.points,
      holes: sorted.slice(1).map(loop => loop.points),
      loops: sorted,
    },
    diagnostics,
  };
}
