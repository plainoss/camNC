import { boardBits, splitByBit } from './board';
import { postProgram, toGcode } from './gcode';
import { maxOf, minOf } from './geom';
import { readGcode } from './analyze';
import { checkProgramSafety, type SafetyFilter } from './safety';
import { progressOver, type OnProgress } from './progress';
import { setupSheet } from './setupSummary';
import { estimateProgramTime } from './timing';
import { toolIdentityKey } from './toolIdentity';
import type { CamSettings, Operation, PartCam } from './toolpaths';
import type { OpSummary, PlanResult } from './plan';

// A generated job's programs, one per bit, with their G-code, timing, safety checks and per-operation numbers. Split
// out of plan.ts.

/** "left: Pocket 2 z=3.5" -> "left · Pocket 4.5 deep" (board programs prefix the operation's owner). */
const label = ({ name, owner, title, passes }: Operation, top: number) => {
  const prefix = owner && name.startsWith(`${owner.name}: `) ? owner.name : undefined;
  const op = prefix ? name.slice(prefix.length + 2) : name;
  const z = op.match(/z=([\d.]+)/);
  const text = title
    ? title[0]!.toUpperCase() + title.slice(1)
    : z
      ? `Pocket ${+(top - +z[1]!).toFixed(2)} deep`
      : op.startsWith('Hole')
        ? 'Through hole'
        : op.startsWith('Outline')
          ? passes.some(p => p.phase === 'finish')
            ? 'Outline + finish lap'
            : 'Outline'
          : op;
  return prefix ? `${prefix} · ${text}` : text;
};

/** Per-operation numbers, safety rules and a preview of a generated program. */
/** `partTop`: the parts' top face, which pocket depths are measured from (the stock may be thicker). */
/**
 * Per-operation numbers, safety rules and a preview of a generated job, as one program per bit (FluidNC can't zero
 * Z during a pause, so bits are swapped between programs). `partTop`: the parts' top face, which pocket depths are
 * measured from (the stock may be thicker).
 */
export function summarize(
  cam: PartCam,
  name: string,
  size: [number, number, number],
  settings: Partial<CamSettings>,
  partTop = cam.stockTop,
  board?: string,
  rotationDeg = 0,
  onProgress?: OnProgress,
  /** Issues to keep (all by default). */
  keep: SafetyFilter = () => true
): PlanResult {
  const split = splitByBit(cam);
  // Writing each program's G-code and timing it, then checking it: both about as long as it has points.
  const points = split.map(p => p.operations.reduce((sum, op) => sum + op.passes.reduce((n, pass) => n + pass.pts.length, 0), 0));
  const progress = progressOver(onProgress, 2 * points.reduce((sum, n) => sum + n, 0));
  const programs = split.map((p, i) => {
    const tool = p.operations[0]!.tool;
    const { gcode, setup } = postProgram(p, {
      partName: split.length > 1 ? `${name}, bit T${tool.number} D=${tool.diameter}` : name,
      board,
      stockSize: size,
      spindleRpm: settings.spindleRpm,
      spindle: settings.spindle,
    });
    const timing = estimateProgramTime(gcode);
    setup.timing = timing;
    progress.done(points[i]!);
    return {
      tool: tool.number,
      diameter: tool.diameter,
      toolKey: toolIdentityKey(tool),
      ...(tool.name && { name: tool.name }),
      ...(tool.shape && tool.shape !== 'flat' && { shape: tool.shape }),
      gcode,
      timeMin: timing.estimatedAutomaticSeconds / 60,
      timing,
      setup,
      setupSheet: setupSheet(setup),
    };
  });
  const ops = opSummaries(cam, partTop);
  const safety = programs.flatMap((p, i) => {
    const issues = checkProgramSafety(split[i]!, p.gcode, {
      stockTop: cam.stockTop,
      size: [size[0], size[1]],
      rotationDeg,
      minZ: settings.finalZ ?? -0.3,
      toolRadius: p.diameter / 2,
    })
      .filter(issue => keep(issue, p.diameter / 2))
      .map(issue => issue.message);
    progress.done(points[i]!);
    return issues;
  });
  // The whole job, for the preview and the totals.
  const moves = programs.flatMap(p => readGcode(p.gcode));
  return {
    gcode: programs.map(p => p.gcode).join('\n'),
    timeMin: programs.reduce((t, p) => t + p.timeMin, 0),
    warnings: cam.warnings,
    safety,
    ops,
    bits: boardBits(cam),
    programs,
    size,
    path: moves.filter(m => !m.rapid && Math.min(m.from[2], m.to[2]) < cam.stockTop - 1e-3).map(m => [m.from, m.to]),
    ...(cam.holeMiddles && { holeMiddles: cam.holeMiddles }),
    ...(cam.outlineNotches && { outlineNotches: cam.outlineNotches }),
  };
}

/** The numbers of each operation. `partTop`: the parts' top face, which pocket depths are measured from. */
export function opSummaries(cam: PartCam, partTop: number): OpSummary[] {
  const one = (ops: typeof cam.operations) => estimateProgramTime(toGcode({ ...cam, operations: ops })).estimatedAutomaticSeconds / 60;
  return cam.operations.map(op => {
    const zs = op.passes.flatMap(p => p.pts.map(q => q[2]));
    const levels = new Set(op.passes.map(p => minOf(p.pts.map(q => q[2])).toFixed(2)));
    // Where it starts cutting: a deeper pocket starts at the floor of the one before.
    const zTop = op.kind === 'pocket' ? Math.min(cam.stockTop, maxOf(zs)) : cam.stockTop;
    const depths = [zTop, ...[...levels].map(Number).sort((a, b) => b - a)];
    return {
      name: op.name,
      // The title's depths are from the part's top; a thicker stock (allowance) doesn't change them.
      label: label(op, partTop),
      kind: op.kind,
      tool: {
        number: op.tool.number,
        diameter: op.tool.diameter,
        ...(op.tool.shape === 'v' && { shape: 'v' as const, angle: op.tool.angle }),
        ...((op.tool.shape === 'ball' || op.tool.shape === 'roundover') && { shape: op.tool.shape }),
        ...(op.tool.name && { name: op.tool.name }),
      },
      zTop,
      zBottom: minOf(zs),
      depthSteps: levels.size,
      levels: depths.slice(1),
      ...(op.passes.some(p => p.phase === 'finish') && { finishes: true }),
      stepdown: Math.max(...depths.slice(1).map((z, i) => depths[i]! - z)),
      // Whole mm/min, as the feeds are set: a stay-down link between pocket passes is slowed to a fraction, which the
      // G-code keeps but the plan doesn't need to show.
      feeds: [...new Set(op.passes.flatMap(p => p.feeds.slice(1).map(Math.round)))].sort((a, b) => b - a),
      timeMin: one([op]),
    };
  });
}
