import { applyPartCuts } from './cutParts';
import { applyExtrudeRemovals, isSpatialRemoval } from './extrudeRemoval';
import { isCadBody, resolveExtrudeSteps } from './extrudeSteps';
import { evaluateCadPartFamily, isCadPart } from './features';
import { evaluateCadPart } from './geometry';
import type { Vec3 } from './placement';
import type { CadDocument, CadPart, CadPoint, CadUsedCurveReference, CadUsedPointReference, EvaluatedCadPart } from './types';
import {
  arcKey,
  circleKey,
  cornerKey,
  cutLevelSide,
  cutLevelZ,
  dot,
  filletedArcs,
  fitCirclePolygon,
  kOnPlane,
  localNormal,
  localToWorld,
  onPlane,
  projectArc2D,
  regionCornerPoints,
  regionCurveIds,
  sketchForCut,
  sketchPointsMap,
  type CadAnalyticCurve2D,
  type CornerInstance,
  type Frame,
} from './usedEdgesMath';

export const resolveFeatureDocument = (document: CadDocument): CadDocument =>
  document.parts.some(part => part.remove && !isSpatialRemoval(part)) ? resolveExtrudeSteps(document) : document;

const partNeedsEvaluation = (document: CadDocument, part: CadPart): boolean =>
  Boolean(
    part.fillets?.length ||
      part.features?.length ||
      part.remove ||
      part.mirrorJoins?.length ||
      part.split ||
      part.revolve ||
      part.regions ||
      document.partCuts?.length ||
      document.parts.some(candidate => candidate.remove || (candidate.addTo && candidate.mergeAll)) ||
      part.sketch.entities.some(entity => (entity.type === 'circle' || entity.type === 'arc') && !entity.construction)
  );

export function evaluateSourceParts(
  document: CadDocument,
  targetIds?: ReadonlySet<string>,
  preEvaluated?: readonly EvaluatedCadPart[]
): Map<string, EvaluatedCadPart> {
  if (preEvaluated) return new Map(preEvaluated.map(part => [part.partId, part]));
  const hasCrossPartOps = Boolean(
    document.partCuts?.length || document.parts.some(part => (part.remove && isSpatialRemoval(part)) || (part.addTo && part.mergeAll))
  );
  if (hasCrossPartOps) {
    const built: EvaluatedCadPart[] = [];
    for (const part of document.parts) {
      if (!isCadBody(document, part)) continue;
      // Shallow-clone filleted parts so in-place thickness edits never hit edgeFillets's part WeakMap.
      const result = evaluateCadPart(part.fillets?.length ? { ...part } : part);
      if (result.part) built.push(evaluateCadPartFamily(part, result.part).part);
    }
    return new Map(applyPartCuts(document, applyExtrudeRemovals(document, built).parts).parts.map(part => [part.partId, part]));
  }
  const map = new Map<string, EvaluatedCadPart>();
  for (const part of document.parts) {
    if ((targetIds && !targetIds.has(part.id)) || !isCadPart(part) || !partNeedsEvaluation(document, part)) continue;
    const result = evaluateCadPart(part.fillets?.length ? { ...part } : part);
    if (result.part) map.set(part.id, evaluateCadPartFamily(part, result.part).part);
  }
  return map;
}

function prepareSourceLookup(
  document: CadDocument,
  except?: string,
  sourcePart?: string | CornerInstance,
  preEvaluated?: readonly EvaluatedCadPart[]
) {
  const resolvedDoc = resolveFeatureDocument(document);
  const sourcePartId = typeof sourcePart === 'string' ? sourcePart : sourcePart?.partId;
  const candidateParts = resolvedDoc.parts.filter(
    part =>
      part.id !== except && (!sourcePartId || part.id === sourcePartId) && isCadPart(part) && !part.thin && (part.drawnOn || part.placement)
  );
  const needEvalIds = new Set(candidateParts.filter(part => partNeedsEvaluation(resolvedDoc, part)).map(part => part.id));
  const evaluatedMap = needEvalIds.size ? evaluateSourceParts(resolvedDoc, needEvalIds, preEvaluated) : new Map<string, EvaluatedCadPart>();
  return { resolvedDoc, candidateParts, evaluatedMap };
}

export function findCutForFeature(document: CadDocument, part: CadPart, featureId: string, copyId?: string, evaluated?: EvaluatedCadPart) {
  const tokens = featureId.split(':');
  let islandIdx: number | undefined;
  let levelIdx = tokens.length - 1;
  if (tokens.length >= 5 && tokens.at(-2) === 'island') {
    islandIdx = Number(tokens.at(-1));
    levelIdx = tokens.length - 3;
  }
  const level = tokens[levelIdx] as 'from' | 'to';
  const cutId = tokens.slice(1, levelIdx).join(':');
  const ev = evaluated ?? evaluateSourceParts(document, new Set([part.id])).get(part.id);
  const cuts = copyId && ev?.copyCuts?.[copyId] ? ev.copyCuts[copyId]! : (ev?.cuts ?? []);
  const cut = cuts.find(c => c.id === cutId);
  return cut ? { cut, z: cutLevelZ(part, cut, level), islandIdx } : null;
}

function visitPartCornerSources(
  resolvedDoc: CadDocument,
  candidateParts: readonly CadPart[],
  evaluatedMap: ReadonlyMap<string, EvaluatedCadPart>,
  sourcePart: string | CornerInstance | undefined,
  visit: (part: CadPart, copyId: string | undefined, local: Vec3, ref: CadUsedPointReference) => void
) {
  for (const part of candidateParts) {
    const copyIds = typeof sourcePart === 'object' ? [sourcePart.copyId] : [undefined, ...(part.copies ?? []).map(copy => copy.id)];
    const evaluated = evaluatedMap.get(part.id);
    const fillets = filletedArcs(part);

    // 1) Authored sketch points always take precedence at their coordinates.
    for (const entity of part.sketch.entities) {
      if (entity.type !== 'point' || entity.construction) continue;
      for (const copyId of copyIds)
        for (const side of ['top', 'bottom'] as const)
          visit(part, copyId, [entity.x, entity.y, side === 'top' ? part.thickness : 0], {
            partId: part.id,
            pointId: entity.id,
            side,
            ...(copyId && { copyId }),
          });
    }

    for (const copyId of copyIds) {
      // 2) Fillet tangent endpoints from part.fillets.
      for (const info of fillets)
        for (const side of ['top', 'bottom'] as const)
          for (const [role, pt] of [
            ['start', info.start],
            ['end', info.end],
          ] as const)
            visit(part, copyId, [pt.x, pt.y, side === 'top' ? part.thickness : 0], {
              partId: part.id,
              ...(copyId && { copyId }),
              side,
              featureId: info.featureId,
              role,
            });

      if (!evaluated) continue;
      const cuts = copyId && evaluated.copyCuts?.[copyId] ? evaluated.copyCuts[copyId]! : (evaluated.cuts ?? []);
      // 3) Evaluated cut-generated vertices (face-sketch pockets, Holes, Remove steps, partCuts, joints).
      for (const cut of cuts) {
        const entry = sketchForCut(part, cut.regionId);
        if (entry) {
          const corners = regionCornerPoints(entry.sketch, regionCurveIds(cut.regionId));
          for (const level of ['from', 'to'] as const) {
            const z = cutLevelZ(part, cut, level),
              side = cutLevelSide(cut, level),
              featureId = `cut:${cut.id}:${level}`;
            for (const pt of corners)
              visit(part, copyId, [entry.underside ? -pt.x : pt.x, pt.y, z], {
                partId: part.id,
                ...(copyId && { copyId }),
                side,
                featureId,
                entityId: pt.id,
              });
          }
        } else if (!fitCirclePolygon(cut.outline)) {
          const emitPoly = (poly: readonly CadPoint[], z: number, side: 'top' | 'bottom', featureId: string) =>
            poly.forEach((pt, i) =>
              visit(part, copyId, [pt.x, pt.y, z], {
                partId: part.id,
                ...(copyId && { copyId }),
                side,
                featureId,
                vertexIndex: i,
              })
            );
          for (const level of ['from', 'to'] as const) {
            const z = cutLevelZ(part, cut, level),
              side = cutLevelSide(cut, level);
            emitPoly(cut.outline, z, side, `cut:${cut.id}:${level}`);
            cut.islands.forEach((island, islandIdx) => {
              if (!fitCirclePolygon(island)) emitPoly(island, z, side, `cut:${cut.id}:${level}:island:${islandIdx}`);
            });
          }
        }
      }

      // 4) Evaluated loops modified by union/intersect/mirrorJoins/split.
      if (
        part.mirrorJoins?.length ||
        part.split ||
        resolvedDoc.partCuts?.some(c => c.operation === 'union' || c.operation === 'intersect')
      ) {
        const loops = copyId && evaluated.copyProfiles?.[copyId] ? evaluated.copyProfiles[copyId]!.loops : evaluated.loops;
        for (const loop of loops) {
          if (
            fitCirclePolygon(loop.points) ||
            (loop.entityIds.length === 1 && part.sketch.entities.find(entity => entity.id === loop.entityIds[0])?.type === 'circle')
          )
            continue;
          loop.points.forEach((pt, i) => {
            for (const side of ['top', 'bottom'] as const)
              visit(part, copyId, [pt.x, pt.y, side === 'top' ? part.thickness : 0], {
                partId: part.id,
                ...(copyId && { copyId }),
                side,
                featureId: `loop:${loop.id}`,
                vertexIndex: i,
              });
          });
        }
      }
    }
  }
}

/**
 * The corners of the other parts, as a sketch on `frame` sees them, so an edge used from the view can be tied to the
 * corners it runs between. Keys are positions rounded to a thousandth of a mm.
 */
export function cadCornerSources(
  document: CadDocument,
  frame: Frame,
  except?: string,
  sourcePart?: string | CornerInstance,
  preEvaluated?: readonly EvaluatedCadPart[]
): Map<string, CadUsedPointReference> {
  const sources = new Map<string, CadUsedPointReference>();
  const { resolvedDoc, candidateParts, evaluatedMap } = prepareSourceLookup(document, except, sourcePart, preEvaluated);
  visitPartCornerSources(resolvedDoc, candidateParts, evaluatedMap, sourcePart, (part, copyId, local, ref) => {
    const at = localToWorld(resolvedDoc, part, local, copyId);
    if (!at) return;
    const { x, y } = onPlane(frame, at);
    const key = cornerKey(x, y);
    if (!sources.has(key)) sources.set(key, ref);
  });
  return sources;
}

/** Match an exact 3D world vertex on a physical part/copy, keeping vertical endpoints distinct across Z. */
export function cadEndpointSourceAtWorld(
  document: CadDocument,
  owner: CornerInstance,
  worldPos: Vec3,
  preEvaluated?: readonly EvaluatedCadPart[]
): CadUsedPointReference | undefined {
  const { resolvedDoc, candidateParts, evaluatedMap } = prepareSourceLookup(document, undefined, owner, preEvaluated);
  let best: { ref: CadUsedPointReference; dist: number } | undefined;
  visitPartCornerSources(resolvedDoc, candidateParts, evaluatedMap, owner, (part, copyId, local, ref) => {
    if (best && best.dist < 1e-3) return;
    const at = localToWorld(resolvedDoc, part, local, copyId);
    if (!at) return;
    const dist = Math.hypot(at[0] - worldPos[0], at[1] - worldPos[1], at[2] - worldPos[2]);
    if (dist < 1e-2 && (!best || dist < best.dist)) best = { ref, dist };
  });
  return best?.ref;
}

/**
 * Analytic circles and circular arcs of the other parts (profiles, holes, fillets, circular cuts) as seen on `frame`,
 * keyed by `circleKey` / `arcKey`. Only parts whose normal is parallel to `frame.normal` project as analytic circles/arcs.
 */
export function cadCurveSources(
  document: CadDocument,
  frame: Frame,
  except?: string,
  sourcePart?: string | CornerInstance,
  preEvaluated?: readonly EvaluatedCadPart[]
): Map<string, CadAnalyticCurve2D> {
  const curves = new Map<string, CadAnalyticCurve2D>();
  const { resolvedDoc, candidateParts, evaluatedMap } = prepareSourceLookup(document, except, sourcePart, preEvaluated);
  const register = (key: string, entry: CadAnalyticCurve2D) => {
    const existing = curves.get(key);
    if (!existing) return curves.set(key, { ...entry, ...(!entry.onPlane && { offPlane: true }) });
    const offPlane = Boolean(existing.offPlane || !existing.onPlane || !entry.onPlane);
    if (existing.onPlane && !entry.onPlane) {
      if (offPlane && !existing.offPlane) curves.set(key, { ...existing, offPlane: true });
      return;
    }
    curves.set(key, { ...entry, ...(offPlane && { offPlane: true }) });
  };

  for (const part of candidateParts) {
    const copyIds = typeof sourcePart === 'object' ? [sourcePart.copyId] : [undefined, ...(part.copies ?? []).map(copy => copy.id)];
    const evaluated = evaluatedMap.get(part.id);
    if (!evaluated) continue;
    const fillets = filletedArcs(part);
    const basePoints = sketchPointsMap(part.sketch);

    for (const copyId of copyIds) {
      const normal = localNormal(resolvedDoc, part, copyId);
      if (!normal || Math.abs(dot(normal, frame.normal)) < 1 - 1e-4) continue;
      const loops = copyId && evaluated.copyProfiles?.[copyId] ? evaluated.copyProfiles[copyId]!.loops : evaluated.loops;
      const activeIds = new Set(loops.flatMap(loop => loop.entityIds));
      const cuts = copyId && evaluated.copyCuts?.[copyId] ? evaluated.copyCuts[copyId]! : (evaluated.cuts ?? []);

      const emitCircle = (cx: number, cy: number, r: number, z: number, used: CadUsedCurveReference) => {
        const at = localToWorld(resolvedDoc, part, [cx, cy, z], copyId);
        if (!at) return;
        const c2 = onPlane(frame, at);
        register(circleKey(c2.x, c2.y, r), {
          kind: 'circle',
          cx: c2.x,
          cy: c2.y,
          r,
          onPlane: Math.abs(c2.z) < kOnPlane,
          used,
          centerUsed: { ...used, role: 'center' },
        });
      };
      const emitArc = (c: CadPoint, r: number, start: number, end: number, z: number, underside: boolean, used: CadUsedCurveReference) => {
        const proj = projectArc2D(resolvedDoc, part, frame, c, r, start, end, z, underside, copyId);
        if (!proj) return;
        register(arcKey(proj.cx, proj.cy, proj.r, proj.startAngle, proj.endAngle), {
          kind: 'arc',
          cx: proj.cx,
          cy: proj.cy,
          r: proj.r,
          startAngle: proj.startAngle,
          endAngle: proj.endAngle,
          x1: proj.x1,
          y1: proj.y1,
          x2: proj.x2,
          y2: proj.y2,
          onPlane: proj.onPlane,
          used,
          centerUsed: { ...used, role: 'center' },
          startUsed: { ...used, role: proj.flipped ? 'end' : 'start' },
          endUsed: { ...used, role: proj.flipped ? 'start' : 'end' },
        });
      };

      for (const entity of part.sketch.entities) {
        if (entity.construction || !activeIds.has(entity.id)) continue;
        const center = entity.type === 'circle' || entity.type === 'arc' ? basePoints.get(entity.centerId) : undefined;
        if (!center) continue;
        for (const side of ['top', 'bottom'] as const) {
          const z = side === 'top' ? part.thickness : 0;
          const used = { partId: part.id, ...(copyId && { copyId }), side, entityId: entity.id };
          if (entity.type === 'circle') emitCircle(center.x, center.y, entity.radius, z, used);
          else if (entity.type === 'arc') emitArc(center, entity.radius, entity.startAngle, entity.endAngle, z, false, used);
        }
      }
      for (const info of fillets)
        for (const side of ['top', 'bottom'] as const)
          emitArc(info.center, info.arc.radius, info.arc.startAngle, info.arc.endAngle, side === 'top' ? part.thickness : 0, false, {
            partId: part.id,
            ...(copyId && { copyId }),
            side,
            featureId: info.featureId,
          });

      for (const cut of cuts) {
        const entry = sketchForCut(part, cut.regionId);
        if (entry) {
          const wanted = new Set(regionCurveIds(cut.regionId));
          const pts = sketchPointsMap(entry.sketch);
          for (const entity of entry.sketch.entities) {
            if (entity.construction || !wanted.has(entity.id)) continue;
            const center = entity.type === 'circle' || entity.type === 'arc' ? pts.get(entity.centerId) : undefined;
            if (!center) continue;
            for (const level of ['from', 'to'] as const) {
              const z = cutLevelZ(part, cut, level),
                used = {
                  partId: part.id,
                  ...(copyId && { copyId }),
                  side: cutLevelSide(cut, level),
                  featureId: `cut:${cut.id}:${level}`,
                  entityId: entity.id,
                };
              if (entity.type === 'circle') emitCircle(entry.underside ? -center.x : center.x, center.y, entity.radius, z, used);
              else if (entity.type === 'arc') emitArc(center, entity.radius, entity.startAngle, entity.endAngle, z, entry.underside, used);
            }
          }
        } else {
          const fitted = fitCirclePolygon(cut.outline);
          if (fitted)
            for (const level of ['from', 'to'] as const)
              emitCircle(fitted.cx, fitted.cy, fitted.r, cutLevelZ(part, cut, level), {
                partId: part.id,
                ...(copyId && { copyId }),
                side: cutLevelSide(cut, level),
                featureId: `cut:${cut.id}:${level}`,
              });
        }
      }
    }
  }
  return curves;
}
