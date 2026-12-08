import type { OpSummary } from '../camTypes';
import type { PlanSettingsV1 } from '../planSettings';

/** The job's pass choices the section edits, and how to change them. */
export interface PassChoices {
  finishLap: boolean;
  entry: 'plunge' | 'ramp';
  onChange: (patch: Pick<PlanSettingsV1, 'finishLap' | 'entry'>) => void;
}

/** Whether an op gets the section: flat-bit pockets and outlines, which cut in laps at depth levels. */
export const hasPassSection = (op: OpSummary) => (op.kind === 'pocket' || op.kind === 'profile') && !op.tool.shape;

/** The section drawing's frame, px: board top at `top`, `depthPx` down to the deepest cut, the wall at `wall`. */
export const kSection = { W: 280, H: 128, top: 18, depthPx: 84, wall: 96, bitPx: 56, stock: 10 };

/** One lap as a band on the section: where it cuts, top down. */
export function sectionBands(op: Pick<OpSummary, 'zTop' | 'zBottom' | 'levels' | 'finishes'>) {
  const levels = op.levels?.length ? op.levels : [op.zBottom];
  const span = Math.max(op.zTop - op.zBottom, 1e-6);
  const y = (z: number) => kSection.top + ((op.zTop - z) / span) * kSection.depthPx;
  let from = op.zTop;
  return levels.map((z, i) => {
    const finish = !!op.finishes && i === levels.length - 1;
    const band = { y0: y(from), y1: y(z), finish, z };
    from = z;
    return band;
  });
}
