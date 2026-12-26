import {
  addArc,
  addCircle,
  addLine,
  addPoint,
  arcKey,
  circleKey,
  cornerKey,
  type CadAnalyticCurve2D,
  type CadDocument,
  type CadPointEntity,
  type CadSketch,
  type cadSketchFrame,
} from '@wbcnc/cad';
import type { PartEdge } from './partEdges';
import { partVertices } from './partVertices';
import { partEdgeSourceKey, type PartEdgeSource } from './partWorldEdges';
import { physicalCornerSources as cadCornerSources, physicalCurveSources } from './studioGeometryReaders';

interface UsedPartEdges {
  sketch: CadSketch;
  selected: string[];
  problem?: string;
}
type Corner = NonNullable<CadPointEntity['used']>;

/** Copy picked model geometry only when every endpoint or analytic curve can stay tied to the chosen physical source. */
export function addUsedPartEdges(
  sketch: CadSketch,
  partEdges: PartEdge[],
  keys: string[],
  source: CadDocument,
  frame: ReturnType<typeof cadSketchFrame> | undefined,
  partId?: string
): UsedPartEdges {
  const refuse = (problem: string): UsedPartEdges => ({ sketch, selected: [], problem });
  const corners = new Map<string, Map<string, Corner>>();
  const curves = new Map<string, Map<string, CadAnalyticCurve2D>>();
  const corner = (owner: PartEdgeSource, x: number, y: number) => {
    const key = partEdgeSourceKey(owner);
    if (!corners.has(key)) corners.set(key, frame ? cadCornerSources(source, frame, partId, owner) : new Map());
    return corners.get(key)!.get(cornerKey(x, y));
  };
  const analyticCurve = (owner: PartEdgeSource, curveKey: string) => {
    const key = partEdgeSourceKey(owner);
    if (!curves.has(key)) curves.set(key, frame ? physicalCurveSources(source, frame, partId, owner) : new Map());
    return curves.get(key)!.get(curveKey);
  };
  const choices = [
    ...partEdges.filter(edge => keys.includes(edge.key)).map(edge => ({ ...edge, type: 'edge' as const })),
    ...partVertices(partEdges)
      .filter(vertex => keys.includes(vertex.key))
      .map(vertex => ({ ...vertex, type: 'vertex' as const })),
  ];
  if (!choices.length) return refuse('Use: pick an available model edge or vertex.');
  let next = sketch;
  const selected: string[] = [];
  for (const choice of choices) {
    if (choice.ambiguous)
      return refuse('Use: this projection has more than one possible part or copy source. Hide an overlapping part, then pick again.');
    // Imported references own their endpoints. Reusing a target point could steal another source's association,
    // or leave an origin-bound endpoint fixed while the chosen source moves.
    const empty = { ...sketch, entities: [], constraints: [] };
    if (choice.type === 'edge' && choice.curve?.kind === 'circle') {
      const matched = analyticCurve(choice, circleKey(choice.curve.cx, choice.curve.cy, choice.curve.r));
      if (!matched || matched.kind !== 'circle') return refuse('Use: this geometry cannot be linked to its source corners yet.');
      const copied = addCircle(empty, { x: matched.cx, y: matched.cy, radius: matched.r });
      const entities = copied.entities.map(entity =>
        entity.type === 'point'
          ? { ...entity, fixed: true, used: matched.centerUsed }
          : entity.type === 'circle'
            ? { ...entity, used: matched.used }
            : entity
      );
      next = { ...next, entities: [...next.entities, ...entities] };
      selected.push(...entities.filter(entity => entity.type !== 'point').map(entity => entity.id));
      continue;
    }
    if (choice.type === 'edge' && choice.curve?.kind === 'arc') {
      const c = choice.curve;
      const matched = analyticCurve(choice, arcKey(c.cx, c.cy, c.r, c.startAngle, c.endAngle));
      if (!matched || matched.kind !== 'arc') return refuse('Use: this geometry cannot be linked to its source corners yet.');
      const copied = addArc(empty, {
        cx: matched.cx,
        cy: matched.cy,
        radius: matched.r,
        startAngle: matched.startAngle,
        endAngle: matched.endAngle,
      });
      const arc = copied.entities.find(entity => entity.type === 'arc')!;
      if (arc.type !== 'arc') continue;
      const entities = copied.entities.map(entity => {
        if (entity.type === 'arc') return { ...entity, used: matched.used };
        if (entity.type !== 'point') return entity;
        const used =
          entity.id === arc.centerId
            ? matched.centerUsed
            : entity.id === arc.startId
              ? matched.startUsed
              : entity.id === arc.endId
                ? matched.endUsed
                : undefined;
        return used ? { ...entity, fixed: true, used } : entity;
      });
      next = { ...next, entities: [...next.entities, ...entities] };
      selected.push(...entities.filter(entity => entity.type !== 'point').map(entity => entity.id));
      continue;
    }
    const points =
      choice.type === 'edge'
        ? [
            [choice.x1, choice.y1],
            [choice.x2, choice.y2],
          ]
        : [[choice.x, choice.y]];
    const references = points.map(([x, y]) => corner(choice, x!, y!));
    if (references.some(reference => !reference)) return refuse('Use: this geometry cannot be linked to its source corners yet.');
    const copied = choice.type === 'edge' ? addLine(empty, choice) : addPoint(empty, { x: choice.x, y: choice.y, fixed: true });
    let at = 0;
    const entities = copied.entities.map(entity =>
      entity.type === 'point' ? { ...entity, fixed: true, used: references[at++]! } : entity
    );
    next = { ...next, entities: [...next.entities, ...entities] };
    selected.push(...entities.filter(entity => entity.type !== 'point' || entity.standalone).map(entity => entity.id));
  }
  return { sketch: next, selected };
}
