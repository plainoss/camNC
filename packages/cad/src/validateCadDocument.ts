import { constructionShapeIssue } from './constructionShape';
import { copyOperationSourceIssue } from './copyOperationSource';
import { curveEndpointIds, isNurbsCurve, tessellateCurve } from './curves';
import { dimensionValueError } from './dimensionValues';
import { constraintEntityIds, entityPointIds, originId } from './document';
import { sketchTargets, validateCadFeatures } from './featureModel';
import { cadFolderIssue } from './folderModel';
import { partCutReliefIssue } from './partCutRelief';
import { linearPatternIssue } from './pattern';
import { pointEquivalence } from './pointEquivalence';
import { slotIssue } from './slot';
import { isOwnedSplineHandle, splineHandleIssue } from './splineHandles';
import { CAD_GEOMETRY_TOLERANCE } from './tolerances';
import { CAD_DOCUMENT_VERSION, type CadDiagnostic, type CadDocument, type CadPoint, type CadPointEntity } from './types';

const distance = (a: CadPoint, b: CadPoint) => Math.hypot(b.x - a.x, b.y - a.y);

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
