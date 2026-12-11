import {
  cadFaceSketches,
  cadSketchRegions,
  designSteps,
  patternMaster,
  pointInPolygon,
  regionInteriorPoint,
  type CadDocument,
  type CadPointEntity,
} from '@wbcnc/cad';
import { shortHandles, type CadReport } from './inspect';
import { reportPrefix } from './reportGeometry';
import { compactSpatialReport } from './compactSpatialReport';
export type { CadCompactSpatialReport, CadCompactSpatialStage } from './compactSpatialReport';

const round = (value: number) => Math.round(value * 1000) / 1000;

/** A model-facing report groups pattern instances; the full report and evaluated geometry retain every instance. */
export function compactCadReport(document: CadDocument, report: CadReport) {
  const { spatial, ...summary } = report;
  const partHandles = shortHandles(document.parts.map(part => part.id));
  const steps = designSteps(reportPrefix(document));
  // Ordered Boolean and Joint steps are reported under `spatial`, but the editor resolves handles against every step, so
  // handles are only as short as they stay unique among all of them.
  const stepHandles = shortHandles(designSteps(document).map(step => step.id));
  const profileSketchLabels = new Map(steps.filter(step => step.kind === 'sketch').map(step => [step.partId, step.label]));
  const faceSketchLabels = new Map(steps.filter(step => step.kind === 'faceSketch').map(step => [step.id, step.label]));
  return {
    ...summary,
    ...(spatial && { spatial: compactSpatialReport(spatial) }),
    featureList: steps.map(({ id, partId, ...step }) => ({
      ...step,
      ref: stepHandles.get(id)!,
      part: document.parts.find(part => part.id === partId)?.name ?? partId,
    })),
    parts: report.parts.map((entry, index) => {
      const part = document.parts[index];
      if (!part)
        return {
          ...entry,
          ref: entry.name,
          sketches: entry.sketches.map(sketch => ({
            ...sketch,
            name: undefined as string | undefined,
            regions: undefined as Array<{ at: number[]; size: number[]; inside?: [number, number] }> | undefined,
          })),
        };
      const faceSketches = cadFaceSketches(part);
      const sketches = [part.sketch, ...faceSketches.map(face => face.sketch)];
      const cuts = new Map<string, (typeof entry.cuts)[number] & { count?: number; lastAt?: number[] }>();
      for (const cut of entry.cuts) {
        const key = cut.ref.split('~')[0]!;
        const first = cuts.get(key);
        if (first) cuts.set(key, { ...first, count: (first.count ?? 1) + 1, lastAt: cut.at });
        else cuts.set(key, cut);
      }
      const addToName = part.addTo ? (document.parts.find(candidate => candidate.id === part.addTo)?.name ?? part.addTo) : undefined;
      return {
        ...entry,
        ref: partHandles.get(part.id)!,
        ...(part.extrude === false && { extruded: false as const }),
        ...(addToName && { addTo: addToName }),
        cuts: [...cuts.values()],
        sketches: entry.sketches.map(
          (
            sketch,
            i
          ): (typeof entry.sketches)[number] & {
            name?: string;
            regions?: Array<{ at: number[]; size: number[]; inside?: [number, number] }>;
          } => {
            const source = sketches[i];
            if (!source) return sketch;
            const handles = shortHandles(source.entities.map(entity => entity.id));
            const replicaIds = new Set(
              source.constraints.flatMap(constraint => {
                if (constraint.type !== 'linearPattern' && constraint.type !== 'circularPattern') return [];
                const master = patternMaster(constraint);
                return constraint.instances.filter(instance => instance !== master).flatMap(instance => instance.activeIds);
              })
            );
            const replicas = new Set([...replicaIds].map(id => handles.get(id)));
            const entityByRef = new Map(source.entities.map(entity => [handles.get(entity.id)!, entity]));
            const points = new Map(
              source.entities.filter((entity): entity is CadPointEntity => entity.type === 'point').map(point => [point.id, point])
            );
            const enrichedEntities = sketch.entities
              .filter(entity => !replicas.has(entity.ref))
              .map(entity => {
                const raw = entityByRef.get(entity.ref);
                if (!raw) return entity;
                if (raw.type === 'circle') {
                  const center = handles.get(raw.centerId);
                  return center ? { ...entity, center } : entity;
                }
                if (raw.type === 'point') {
                  return { ...entity, at: [round(raw.x), round(raw.y)] };
                }
                if ((raw.type === 'spline' && !raw.closed) || raw.type === 'bezier' || raw.type === 'conic') {
                  const start = points.get(raw.startId);
                  const end = points.get(raw.endId);
                  if (start && end) {
                    return { ...entity, a: [round(start.x), round(start.y)], b: [round(end.x), round(end.y)] };
                  }
                }
                return entity;
              });
            const sketchName =
              i === 0 ? (profileSketchLabels.get(part.id) ?? part.sketchName) : faceSketchLabels.get(faceSketches[i - 1]?.id ?? '');
            const regions = cadSketchRegions(part, source.id)
              .filter(region => !region.curveIds.some(id => replicaIds.has(id)))
              .map(region => {
                const xs = region.points.map(p => p.x);
                const ys = region.points.map(p => p.y);
                const x0 = Math.min(...xs);
                const y0 = Math.min(...ys);
                const candidate = regionInteriorPoint(region.points);
                const inside = candidate && !region.holes.some(hole => pointInPolygon(candidate, hole)) ? candidate : null;
                return {
                  at: [round(x0), round(y0)],
                  size: [round(Math.max(...xs) - x0), round(Math.max(...ys) - y0)],
                  ...(inside && { inside: [round(inside.x), round(inside.y)] as [number, number] }),
                };
              });
            return {
              ...sketch,
              ...(sketchName && { name: sketchName }),
              entities: enrichedEntities,
              ...(regions.length && { regions }),
            };
          }
        ),
      };
    }),
    ...(report.steps && { steps: report.steps.map(step => (step.kind === 'pattern' ? { ...step, copies: step.copies.length } : step)) }),
  };
}
