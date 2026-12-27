import { cadVariableScope, parseCadValue, type CadDocument, type CadPoint, type CadSketch } from '@wbcnc/cad';
import { curveExtremaPoints } from './curveBounds';
import { nativeCurveReport } from './curveReport';
import type { CadExpectation, CadReportEntity, CadReportPart } from './inspectTypes';

export const round = (value: number) => Math.round(value * 1000) / 1000;
export const xy = (p: CadPoint) => [round(p.x), round(p.y)];

/** Where each arc and circle in a sketch reaches furthest along x and y. */
export function curveExtremes(sketch: CadSketch | undefined): CadPoint[] {
  if (!sketch) return [];
  const points = new Map(sketch.entities.flatMap(e => (e.type === 'point' ? [[e.id, e] as const] : [])));
  return sketch.entities.flatMap(e => {
    if (e.type !== 'circle' && e.type !== 'arc') {
      if (!['bezier', 'spline', 'ellipse', 'conic'].includes(e.type) || e.type === 'point') return [];
      try {
        return curveExtremaPoints(e, points);
      } catch {
        return [];
      }
    }
    const center = points.get(e.centerId);
    if (!center) return [];
    const extremes = [0, 1, 2, 3].map(quarter => ({
      angle: (quarter * Math.PI) / 2,
      x: center.x + e.radius * Math.cos((quarter * Math.PI) / 2),
      y: center.y + e.radius * Math.sin((quarter * Math.PI) / 2),
    }));
    if (e.type === 'circle') return extremes;
    const start = points.get(e.startId),
      end = points.get(e.endId);
    if (!start || !end) return [];
    const turn = (angle: number) => ((angle % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
    const from = Math.atan2(start.y - center.y, start.x - center.x),
      sweep = turn(Math.atan2(end.y - center.y, end.x - center.x) - from);
    // Arcs run counterclockwise from start to end.
    return extremes.filter(extreme => turn(extreme.angle - from) <= sweep + 1e-9);
  });
}

function distanceToLoop(p: CadPoint, loop: readonly CadPoint[]) {
  return Math.min(
    ...loop.map((a, i) => {
      const b = loop[(i + 1) % loop.length]!,
        dx = b.x - a.x,
        dy = b.y - a.y;
      const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1)));
      return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
    })
  );
}

/**
 * A loop's box. Curves are drawn as chords that fall short of them, so the extremes of the curves it was drawn from,
 * which lie within a chord's sag of it, count too.
 */
export function bounds(loop: readonly CadPoint[], curves: readonly CadPoint[] = []) {
  const points = [...loop, ...curves.filter(p => distanceToLoop(p, loop) < 0.1)];
  const xs = points.map(p => p.x),
    ys = points.map(p => p.y);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  return { at: [round(x0), round(y0)], size: [round(x1 - x0), round(y1 - y0)], center: [round((x0 + x1) / 2), round((y0 + y1) / 2)] };
}

/** The shortest prefix of at least 4 characters that names each ID on its own. */
export function shortHandles(ids: readonly string[]): Map<string, string> {
  const handles = new Map<string, string>();
  for (const id of ids) {
    let length = Math.min(4, id.length);
    while (length < id.length && ids.some(other => other !== id && other.startsWith(id.slice(0, length)))) length++;
    handles.set(id, id.slice(0, length));
  }
  return handles;
}

export function reportEntities(sketch: CadSketch, handles: ReadonlyMap<string, string>): CadReportEntity[] {
  const ref = (id: string) => handles.get(id)!;
  const points = new Map(sketch.entities.flatMap(e => (e.type === 'point' ? [[e.id, e] as const] : [])));
  const at = (id: string) => xy(points.get(id)!);
  return sketch.entities.flatMap((e): CadReportEntity[] => {
    const flag = e.construction ? ({ construction: true } as const) : {};
    if (e.type === 'point') return e.standalone ? [{ ref: ref(e.id), type: 'point', ...flag }] : [];
    if (e.type === 'line')
      return e.owner
        ? []
        : [{ ref: ref(e.id), type: 'line', a: at(e.startId), b: at(e.endId), ends: [ref(e.startId), ref(e.endId)], ...flag }];
    if (e.type === 'circle') return [{ ref: ref(e.id), type: 'circle', at: at(e.centerId), d: round(e.radius * 2), ...flag }];
    if (e.type === 'arc')
      return [
        {
          ref: ref(e.id),
          type: 'arc',
          at: at(e.centerId),
          r: round(e.radius),
          a: at(e.startId),
          b: at(e.endId),
          ends: [ref(e.startId), ref(e.endId)],
          ...flag,
        },
      ];
    return [{ ref: ref(e.id), type: e.type, ...nativeCurveReport(sketch, e, ref), ...flag }];
  });
}

export function checkExpectation(want: CadExpectation, part: CadReportPart, freedom: number, document: CadDocument): string[] {
  const tolerance = want.tolerance ?? 0.01;
  const close = (a: number, b: number) => Math.abs(a - b) <= tolerance;
  const failures: string[] = [];
  const value = (input: number | string, field: string): number => {
    if (typeof input === 'number') return input;
    const parsed = parseCadValue(input, { unit: 'mm', variables: cadVariableScope(document), lengthUnit: 'mm' });
    if ('error' in parsed) {
      failures.push(`${field}: invalid expression "${input}": ${parsed.error}`);
      return NaN;
    }
    return parsed.value;
  };
  const wantedSize = want.size?.map(input => value(input, 'size'));
  const thickness = want.thickness === undefined ? undefined : value(want.thickness, 'thickness');
  const depths = want.depths?.map(input => value(input, 'depths'));
  const size = part.outline?.size;
  if (want.size && !(size && close(size[0]!, wantedSize![0]!) && close(size[1]!, wantedSize![1]!)))
    failures.push(`size: wanted ${want.size.join(' × ')}, got ${size?.join(' × ') ?? 'no outline'}`);
  if (want.thickness !== undefined && !close(part.thickness, thickness!))
    failures.push(`thickness: wanted ${want.thickness}, got ${part.thickness}`);
  if (want.notches !== undefined && part.notches !== want.notches) failures.push(`notches: wanted ${want.notches}, got ${part.notches}`);
  if (want.holes !== undefined && part.holes !== want.holes) failures.push(`holes: wanted ${want.holes}, got ${part.holes}`);
  const pockets = part.cuts.filter(cut => !cut.through).length;
  if (want.pockets !== undefined && pockets !== want.pockets) failures.push(`pockets: wanted ${want.pockets}, got ${pockets}`);
  if (want.freedom !== undefined && freedom !== want.freedom) failures.push(`freedom: wanted ${want.freedom}, got ${freedom}`);
  if (want.depths) {
    const got = part.cuts.map(cut => cut.to);
    if (got.length !== want.depths.length || got.some((depth, i) => !close(depth, depths![i]!)))
      failures.push(`depths: wanted ${want.depths.join(', ')}, got ${got.join(', ')}`);
  }
  return failures;
}

const kAxisNames: [string, readonly number[]][] = [
  ['+x', [1, 0, 0]],
  ['-x', [-1, 0, 0]],
  ['+y', [0, 1, 0]],
  ['-y', [0, -1, 0]],
  ['+z', [0, 0, 1]],
  ['-z', [0, 0, -1]],
];
const axisName = (v: readonly number[]) =>
  kAxisNames.find(([, axis]) => axis.every((c, i) => Math.abs(c - v[i]!) < 1e-6))?.[0] ?? `(${v.map(c => round(c)).join(', ')})`;

/** A face's frame as a sentence, so a script's author can see where a part drawn on it starts and which way it runs. */
export function frameInWords(
  on: string,
  frame: { origin: readonly number[]; x: readonly number[]; y: readonly number[]; normal: readonly number[] }
) {
  return `${on}: sketch origin at ${frame.origin.map(round).join(', ')}, its x along ${axisName(frame.x)}, its y along ${axisName(frame.y)}, looking ${axisName(frame.normal)}.`;
}
