import { isRapidSegment } from '@/visualize/depthInspection';
import type { ParsedToolpath } from '@/visualize/gcodeParsing';
import type { OpSummary } from '../camTypes';
import type { PlanOp } from './planModel';

type V3 = [number, number, number];

/**
 * Whether an op's descending feed moves are its way in (ramps and plunges of flat-bit pockets and outlines), not
 * cutting along a surface: a ball, V or roundover bit, and a V-carve, follow sloped faces on purpose.
 */
export const entriesApart = (summary: Pick<OpSummary, 'kind' | 'tool'> | undefined) =>
  !!summary && summary.kind !== 'vcarve' && !summary.tool.shape;

/**
 * An op's moves as segment point pairs: cutting at a depth, the way in (with `apart`: feed moves going down, a ramp
 * or plunge, drawn apart so a long zig-zag ramp in a narrow slot doesn't read as many passes), and rapids.
 */
export function opSegments(toolpath: ParsedToolpath, op: Pick<PlanOp, 'from' | 'to'>, apart: boolean) {
  const points = toolpath.pathPoints;
  const cuts: V3[] = [];
  const entries: V3[] = [];
  const rapids: V3[] = [];
  for (let i = op.from; i <= op.to; i++) {
    const [a, b] = [points[i - 1], points[i]];
    if (a.equals(b)) continue;
    const into = isRapidSegment(toolpath, i) ? rapids : apart && b.z < a.z - 1e-6 ? entries : cuts;
    into.push([a.x, a.y, a.z], [b.x, b.y, b.z]);
  }
  return { cuts, entries, rapids };
}
