import { carry, conjugate, halfLapBoxes, kSquare, splitBackbone, toLocal, toolBoxes, toWorld } from './partCutGeometry';
import type { JointInstance } from './partJointStep';
import { rotateVector, type Vec3 } from './placement';
import type { CadPart, CadPartCut, CadPlacement, EvaluatedCadPart } from './types';

export interface SplitJointCutContext {
  step: CadPartCut;
  split: number;
  parallel: boolean;
  normal: Vec3;
  isHalf: boolean;
  canUseHalfLapFallback: (refused: string) => boolean;
  axisInInto: 0 | 1;
  occupiedTools?: boolean;
  target: JointInstance;
  intoSource: CadPart;
  into: EvaluatedCadPart;
  intoAt: CadPlacement;
  partId: string;
  targetId: string;
  key: string;
  at: CadPlacement;
  shape: EvaluatedCadPart;
  name: string;
  toolSource: CadPart;
  foundBoxes: [Vec3, Vec3][];
  targets: Map<string, JointInstance[]>;
  warn: (message: string, code?: string) => void;
  cutBoxes: (target: { shape: EvaluatedCadPart }, intoSource: CadPart, name: string, boxes: [Vec3, Vec3][], prefix: string) => void;
}

/**
 * Cuts alternate half-lap or finger-joint segments out of both overlapping parts for a single placed target/tool pair.
 * Returns `{ refused: true }` when the reverse reach or backbone check fails so `applyPartCuts` can avoid emitting
 * a spurious `joint-unresolved` non-overlap warning.
 */
export function applySplitJointCut(context: SplitJointCutContext): { refused: boolean } {
  const {
    step,
    split,
    parallel,
    normal,
    isHalf,
    canUseHalfLapFallback,
    axisInInto,
    occupiedTools,
    target,
    intoSource,
    into,
    intoAt,
    partId,
    targetId,
    key,
    at,
    shape,
    name,
    toolSource,
    foundBoxes,
    targets,
    warn,
    cutBoxes,
  } = context;

  let reverse = toolBoxes(into, intoAt, shape, at, occupiedTools, intoSource);
  if ('refused' in reverse && canUseHalfLapFallback(reverse.refused) && isHalf && !parallel) {
    reverse = halfLapBoxes(into, intoAt, shape, at, axisInInto, occupiedTools, intoSource);
  }
  if ('refused' in reverse) {
    warn(`${intoSource.name} ${reverse.refused} where it reaches into ${name}, so it can't be cut from it yet.`);
    return { refused: true };
  }
  const opposite = reverse.boxes.map(bounds => carry(at, intoAt, bounds));
  // Both outlines limit the overlap: a stepped board may stop short of its bounding box here.
  const overlap = foundBoxes.flatMap(([lo, hi]) =>
    opposite.flatMap(([rlo, rhi]) => {
      const bottom = [0, 1, 2].map(a => Math.max(lo[a]!, rlo[a]!)) as Vec3,
        top = [0, 1, 2].map(a => Math.min(hi[a]!, rhi[a]!)) as Vec3;
      return bottom.every((value, a) => top[a]! - value > kSquare) ? [[bottom, top] as [Vec3, Vec3]] : [];
    })
  );
  if (!overlap.length) return { refused: false };
  const span = (axis: 0 | 1) => Math.max(...overlap.map(bounds => bounds[1][axis])) - Math.min(...overlap.map(bounds => bounds[0][axis]));
  // A strip sketched on a board's face can extrude across its thickness into a perpendicular board.
  // Its extrusion axis is still parallel to the first board's: the longer shared span runs along the joint.
  const axis = parallel ? (span(0) >= span(1) ? 0 : 1) : ([0, 1] as const).find(a => Math.abs(normal[a]) < kSquare)!;
  const unit: Vec3 = [0, 0, 0];
  unit[axis] = 1;
  const localAxis = (placement: CadPlacement) => {
    const direction = rotateVector(conjugate(placement.rotation), rotateVector(intoAt.rotation, unit));
    return ([0, 1] as const).find(a => Math.abs(direction[a]) > 1 - kSquare)!;
  };
  // Each board needs its own connection. A thicker tool's depth backbone cannot keep a thinner
  // target from being severed into strips; clearance must also leave the connection intact.
  if (
    parallel &&
    (!splitBackbone(into, overlap, axis, step.clearance) ||
      !splitBackbone(
        shape,
        overlap.map(bounds => carry(intoAt, at, bounds)),
        localAxis(at),
        step.clearance
      ))
  ) {
    warn(`${name} and ${intoSource.name} each need material beyond or alongside the overlap to connect the fingers of a split joint.`);
    return { refused: true };
  }
  const world = rotateVector(intoAt.rotation, unit);
  // Orient the shared line towards its positive world end, independent of either sketch's direction.
  const sign = world.find(value => Math.abs(value) > kSquare)! < 0 ? -1 : 1;
  // Each separate stretch of the overlap along the joint is its own joint: a board with two tenons through
  // another halves each tenon, rather than one half of the whole span taking a tenon away entirely.
  const runs: { lo: number; hi: number }[] = [];
  for (const [bottom, top] of [...overlap].sort((a, b) => a[0][axis] - b[0][axis])) {
    const last = runs.at(-1);
    if (last && bottom[axis] <= last.hi + kSquare) last.hi = Math.max(last.hi, top[axis]);
    else runs.push({ lo: bottom[axis], hi: top[axis] });
  }
  const count = split;
  const runSegments = (
    { lo, hi }: { lo: number; hi: number },
    boxes: [Vec3, Vec3][],
    placement: CadPlacement,
    parity: number
  ): [Vec3, Vec3][] => {
    const a = localAxis(placement);
    return Array.from({ length: count }, (_, i) => i).flatMap(i => {
      if (i % 2 !== parity) return [];
      const from = sign > 0 ? hi - ((i + 1) * (hi - lo)) / count : lo + (i * (hi - lo)) / count,
        to = sign > 0 ? hi - (i * (hi - lo)) / count : lo + ((i + 1) * (hi - lo)) / count;
      const point: Vec3 = [0, 0, 0];
      point[axis] = from;
      const first = toLocal(placement, toWorld(intoAt, point))[a];
      point[axis] = to;
      const last = toLocal(placement, toWorld(intoAt, point))[a];
      return boxes.flatMap(([bottom, top]) => {
        const low: Vec3 = [...bottom],
          high: Vec3 = [...top];
        low[a] = Math.max(low[a], Math.min(first, last));
        high[a] = Math.min(high[a], Math.max(first, last));
        // Perpendicular extrusions need through slots. A face-sketched board instead keeps the depth
        // outside the overlap as its backbone; extending these cuts through would sever its fingers.
        if (!parallel) {
          low[2] = 0;
          high[2] = placement === intoAt ? into.thickness : shape.thickness;
        }
        return high[a] - low[a] > kSquare ? [[low, high] as [Vec3, Vec3]] : [];
      });
    });
  };
  const segments = (boxes: [Vec3, Vec3][], placement: CadPlacement, parity: number): [Vec3, Vec3][] =>
    runs.flatMap(run => runSegments(run, boxes, placement, parity));
  const receiver = targets.get(partId)!.find(instance => instance.key === key.slice(1))!;
  cutBoxes(target, intoSource, name, segments(overlap, intoAt, 0), `cut-parts:${step.id}:${partId}${key}`);
  cutBoxes(
    receiver,
    toolSource,
    intoSource.name,
    segments(
      overlap.map(bounds => carry(intoAt, at, bounds)),
      at,
      1
    ),
    `cut-parts:${step.id}:${targetId}:lap${target.key ? `:${target.key}` : ''}`
  );
  return { refused: false };
}
