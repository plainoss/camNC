import type { CadDocument, CadPart, CadPartCut } from '@wbcnc/cad';
import type { CadReportIssue } from '@wbcnc/cad-script';

const kLinear = new Set(['distanceX', 'distanceY', 'positionX', 'positionY']);
/** Multiples of the board a joined piece's sizes are usually made of: half for a housing's depth, one, two or three sides. */
const kBoardMultiples = [0.5, 1, 1.5, 2, 3];
/** Small clearances, tolerances and nudges (`<= 1 mm`) are never board-derived dimensions. */
const kMinCheckValue = 1;
const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;
type Dimension = {
  id: string;
  type: 'distanceX' | 'distanceY' | 'positionX' | 'positionY';
  value: number;
  expression?: string;
  pointId?: string;
};
const dimensions = (part: CadPart): Dimension[] =>
  part.sketch.constraints.filter(constraint => kLinear.has(constraint.type) && 'value' in constraint) as unknown as Dimension[];

interface ProfileBounds {
  minX: number;
  minY: number;
  width: number;
  height: number;
  circleCenters: ReadonlySet<string>;
}

function profileBounds(part: CadPart): ProfileBounds | undefined {
  const circleCenters = new Set(part.sketch.entities.flatMap(e => (e.type === 'circle' && !e.construction ? [e.centerId] : [])));
  const points = part.sketch.entities.filter(
    (e): e is Extract<CadPart['sketch']['entities'][number], { type: 'point' }> =>
      e.type === 'point' && !e.construction && !circleCenters.has(e.id)
  );
  if (!points.length) return undefined;
  const xs = points.map(p => p.x),
    ys = points.map(p => p.y);
  const minX = Math.min(...xs),
    maxX = Math.max(...xs),
    minY = Math.min(...ys),
    maxY = Math.max(...ys);
  return { minX, minY, width: maxX - minX, height: maxY - minY, circleCenters };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const list = (names: string[]) => [...new Set(names)].join(', ');

/** Parts the script made or whose thickness or plane it changed: only those are the assistant's to word. */
function touchedParts(start: CadDocument, candidate: CadDocument): CadPart[] {
  const before = new Map(start.parts.map(part => [part.id, part]));
  return candidate.parts.filter(part => {
    if (part.extrude === false) return false;
    const old = before.get(part.id);
    return !old || old.thickness !== part.thickness || !same(old.drawnOn, part.drawnOn) || !same(old.cornerRelief, part.cornerRelief);
  });
}

function touchedCuts(start: CadDocument, candidate: CadDocument): CadPartCut[] {
  const before = new Map((start.partCuts ?? []).map(cut => [cut.id, cut]));
  return (candidate.partCuts ?? []).filter(cut => {
    if (cut.operation && cut.operation !== 'subtract') return false;
    const old = before.get(cut.id);
    return !old || old.clearance !== cut.clearance || !same(old.cornerRelief, cut.cornerRelief);
  });
}

/**
 * Sizes the assistant wrote as fixed numbers where the design should follow its material and cutter: a board's
 * thickness, the offset that places a board from another's thickness, a joint's clearance and its dogbone diameter.
 * Written from variables, changing the stock or the bit re-flows the whole piece.
 */
export function fixedSizeWarnings(start: CadDocument, candidate: CadDocument): CadReportIssue[] {
  const warnings: CadReportIssue[] = [];
  const parts = touchedParts(start, candidate);
  const partName = new Map(candidate.parts.map(part => [part.id, part.name]));
  const fixedThickness = parts.filter(part => !part.thicknessExpression);
  if (fixedThickness.length)
    warnings.push({
      code: 'fixed-thickness',
      message: `${list(fixedThickness.map(part => `${part.name} (${part.thickness} mm)`))} ${fixedThickness.length > 1 ? 'have' : 'has'} a fixed thickness. Add d.variable('board', '<stock>mm') once and pass thickness: 'board', so changing the material re-flows the design.`,
    });
  // A fixed size, position or offset that is a few board thicknesses, or an outer span less some, was worked out from
  // the board by hand: 57 for a 66 wide bed less three 3 mm boards, or a footboard 97 back on a 100 long bed.
  const boards = [...new Set(parts.map(part => part.thickness))];
  const boundsByPart = new Map<string, ProfileBounds>();
  for (const part of candidate.parts) {
    if (part.extrude === false) continue;
    const bounds = profileBounds(part);
    if (bounds) boundsByPart.set(part.id, bounds);
  }
  const otherOuterSizes = (partId?: string) =>
    [...boundsByPart.entries()]
      .filter(([id]) => id !== partId)
      .flatMap(([, bounds]) => [bounds.width, bounds.height].filter(v => v > kMinCheckValue));
  const matchesBoardMultiple = (value: number) =>
    value > kMinCheckValue && boards.some(board => kBoardMultiples.some(k => near(value, k * board)));
  const matchesTrimmedSpan = (value: number, partId?: string) =>
    value > kMinCheckValue &&
    boards.some(board =>
      otherOuterSizes(partId).some(
        size => size >= 4 * board && size > value && value >= size / 2 && kBoardMultiples.some(k => near(value, size - k * board))
      )
    );
  const fixedOffset = parts.filter(part => {
    if (!part.drawnOn || part.drawnOn.offsetExpression) return false;
    const offset = Math.abs(part.drawnOn.offset);
    return matchesBoardMultiple(offset) || matchesTrimmedSpan(offset, part.id);
  });
  if (fixedOffset.length)
    warnings.push({
      code: 'fixed-offset',
      message: `${list(fixedOffset.map(part => `${part.name} (offset ${part.drawnOn!.offset} mm)`))} ${fixedOffset.length > 1 ? 'are' : 'is'} placed at a fixed offset worked out from the board thickness. Write drawOn offsets as expressions of the variables, such as 'board' or '-(length - board)', so parts stay against each other when the material changes.`,
    });
  // Only in a piece of several boards: a lone board's sizes are its own. Only check outer board origins/spans so
  // unrelated constants inside paths, fillets, slots, holes or small clearances (<= 1 mm) do not false-positive.
  const isFixedBoardDimension = (part: CadPart, dimension: Dimension, bounds: ProfileBounds, hasSketchExpression: boolean) => {
    if (dimension.expression) return false;
    const value = Math.abs(dimension.value);
    if (value <= kMinCheckValue) return false;
    if (dimension.type === 'positionX' || dimension.type === 'positionY') {
      if (dimension.pointId && bounds.circleCenters.has(dimension.pointId)) return false;
      const isOuterOrigin = dimension.type === 'positionX' ? near(dimension.value, bounds.minX) : near(dimension.value, bounds.minY);
      return isOuterOrigin && (matchesBoardMultiple(value) || matchesTrimmedSpan(value, part.id));
    }
    const isOuterSpan = dimension.type === 'distanceX' ? near(dimension.value, bounds.width) : near(dimension.value, bounds.height);
    if (!isOuterSpan) return false;
    if (part.thicknessExpression && hasSketchExpression) return false;
    return matchesTrimmedSpan(value, part.id);
  };
  const derived =
    parts.length > 1
      ? parts.filter(part => {
          const bounds = boundsByPart.get(part.id);
          if (!bounds) return false;
          const partDims = dimensions(part);
          const hasSketchExpression = partDims.some(d => Boolean(d.expression));
          return partDims.some(dimension => isFixedBoardDimension(part, dimension, bounds, hasSketchExpression));
        })
      : [];
  if (derived.length)
    warnings.push({
      code: 'fixed-board-size',
      message: `${list(derived.map(part => part.name))} ${derived.length > 1 ? 'have' : 'has'} fixed sketch sizes or positions worked out from the board thickness. Write them as expressions such as 'board', 'board*1.5' or 'width - 3*board', so they follow the material.`,
    });
  const cuts = touchedCuts(start, candidate);
  const cutName = (cut: CadPartCut) => list(cut.targets.map(target => partName.get(target.split(':')[0]!) ?? target));
  const fixedClearance = cuts.filter(cut => cut.clearance !== 0 && !cut.clearanceExpression);
  if (fixedClearance.length)
    warnings.push({
      code: 'fixed-clearance',
      message: `The joints cut into ${list(fixedClearance.map(cutName))} use a fixed clearance (${list(fixedClearance.map(cut => `${cut.clearance} mm`))}). Add d.variable('fit', '0.1mm') and pass clearance: 'fit'.`,
    });
  const fixedBit = [
    ...cuts
      .filter(cut => cut.cornerRelief && !cut.cornerRelief.diameterExpression)
      .map(cut => ({ name: cutName(cut), diameter: cut.cornerRelief!.diameter })),
    ...parts
      .filter(part => part.cornerRelief && !part.cornerRelief.diameterExpression)
      .map(part => ({ name: part.name, diameter: part.cornerRelief!.diameter })),
  ];
  if (fixedBit.length)
    warnings.push({
      code: 'fixed-bit',
      message: `The dogbones in ${list(fixedBit.map(relief => relief.name))} are sized for a fixed ${list(fixedBit.map(relief => `${relief.diameter} mm`))} bit. Add d.variable('cutter', '<cutter>mm') and pass cornerRelief: { dogbone: 'cutter' }, so changing the cutter re-flows the joints.`,
    });
  return warnings;
}
