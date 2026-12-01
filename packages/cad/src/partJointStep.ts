import { mirrorEvaluatedPart } from './copies';
import { joinedCutReferences } from './joinedCutReferences';
import { effectivePartCutRelief } from './partCutRelief';
import { resolvePartCutTargets } from './partCutTargetSelection';
import {
  carryBox,
  jointContact,
  jointContactKey,
  jointMortiseBoxes,
  mirroredBox,
  mirroredContact,
  shapeTenonPart,
  type JointBox,
  type JointContact,
} from './partJoint';
import { rotateVector } from './placement';
import type { CadDocument, CadPart, CadPartCut, CadPartJoint, CadPlacement, EvaluatedCadPart } from './types';

/** One placed instance of a part, as applyPartCuts cuts it: the original (key '') or a copy, mirrored or not. */
export interface JointInstance {
  key: string;
  at: CadPlacement | undefined;
  shape: EvaluatedCadPart;
  mirrored: boolean;
}

const kSquare = 1e-6;
const conjugate = ([x, y, z, w]: readonly number[]) => [-x!, -y!, -z!, w!];
/** Whether one placement's axes each lie along one of the other's. */
function square(a: CadPlacement, b: CadPlacement): boolean {
  return (
    [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ] as [number, number, number][]
  ).every(axis => {
    const turned = rotateVector(conjugate(a.rotation), rotateVector(b.rotation, axis));
    return turned.filter(c => Math.abs(Math.abs(c) - 1) < kSquare).length === 1;
  });
}

/**
 * Makes one Joint step: each tenon part (tool) is shaped where it meets a mortise part (target), and each mortise part
 * gets the matching slot, mortise or housing through `cutBoxes`, which adds the clearance and corner relief. The tenon
 * part's outline is shared by its copies, so a family that meets in several places gets a joint at each of them.
 */
export function applyPartJoint(context: {
  document: CadDocument;
  step: CadPartCut & { joint: CadPartJoint };
  sources: Map<string, CadPart>;
  instances: Map<string, JointInstance[]>;
  before: Map<string, EvaluatedCadPart>;
  warn: (message: string, code?: string) => void;
  cutBoxes: (target: JointInstance, intoSource: CadPart, name: string, boxes: JointBox[], prefix: string) => void;
}): { made: number; refused: boolean } {
  const { document, step, sources, instances, before, warn, cutBoxes } = context;
  const { joint } = step;
  let made = 0,
    refused = false;
  const selection = resolvePartCutTargets(
    document,
    joinedCutReferences(document, step.targets).map(item => item.reference)
  );
  if (selection.missing.length) {
    refused = true;
    warn('A mortise part of this joint no longer exists. Choose another one.', 'part-cut-target-missing');
  }
  const mortises = selection.targets.flatMap(({ part, copyId }) =>
    (instances.get(part.id) ?? [])
      .filter(instance => instance.at && (copyId === undefined || instance.key === copyId))
      .map(instance => ({ source: part, instance }))
  );
  const touched = new Set<JointInstance>();
  for (const { reference } of joinedCutReferences(document, step.tools)) {
    const [partId, copyId] = reference.split(/:(.*)/s) as [string, string?];
    const source = sources.get(partId);
    const family = instances.get(partId);
    const original = before.get(partId);
    if (!source || !family || !original) continue;
    if (copyId !== undefined) {
      refused = true;
      warn(`A joint shapes every copy of ${source.name} alike, so it takes the whole part, not one copy.`, 'joint-copy-tenon');
      continue;
    }
    // Every place a copy of the tenon part meets a mortise part, in the family's own (unmirrored) sketch frame.
    const meetings: { tenon: JointInstance; mortise: (typeof mortises)[number]; contact: JointContact }[] = [];
    for (const tenon of family) {
      if (!tenon.at) continue;
      for (const mortise of mortises) {
        if (mortise.source.id === partId || !square(tenon.at, mortise.instance.at!)) continue;
        const contact = jointContact(tenon.shape, tenon.at, mortise.instance.shape, mortise.instance.at!);
        if (contact) meetings.push({ tenon, mortise, contact: tenon.mirrored ? mirroredContact(contact) : contact });
      }
    }
    if (!meetings.length) continue;
    const reliefSetting = step.cornerRelief === undefined ? source.cornerRelief : step.cornerRelief;
    const shaped = shapeTenonPart(
      original,
      meetings.map(meeting => meeting.contact),
      joint,
      { clearance: step.clearance, ...(reliefSetting && { relief: reliefSetting.diameter }), cutId: `joint:${step.id}:${partId}` }
    );
    for (const problem of shaped.problems) {
      refused = true;
      warn(`${source.name}: ${problem}`, 'joint-unresolved');
    }
    if (!shaped.layouts.size) continue;
    const pockets = (shaped.part.cuts ?? []).filter(cut => !(original.cuts ?? []).includes(cut));
    const profile = { outline: shaped.part.outline, holes: shaped.part.holes, loops: shaped.part.loops };
    const mirroredShape = mirrorEvaluatedPart({ ...shaped.part, cuts: pockets });
    for (const tenon of family) {
      const own = tenon.mirrored ? { ...mirroredShape, partId: tenon.shape.partId } : { ...shaped.part, ...profile };
      tenon.shape = {
        ...tenon.shape,
        outline: own.outline,
        holes: own.holes,
        loops: own.loops,
        ...((tenon.shape.cuts || pockets.length) && {
          cuts: [...(tenon.shape.cuts ?? []), ...(tenon.mirrored ? (mirroredShape.cuts ?? []) : pockets)],
        }),
      };
    }
    before.set(partId, {
      ...original,
      ...profile,
      ...((original.cuts || pockets.length) && { cuts: [...(original.cuts ?? []), ...pockets] }),
    });
    for (const { tenon, mortise, contact } of meetings) {
      const layout = shaped.layouts.get(jointContactKey(contact));
      if (!layout) continue;
      const boxes = jointMortiseBoxes(layout, original.thickness).map(bounds =>
        carryBox(tenon.at!, mortise.instance.at!, tenon.mirrored ? mirroredBox(bounds) : bounds)
      );
      const count = mortise.instance.shape.cuts?.length ?? 0;
      cutBoxes(mortise.instance, mortise.source, source.name, boxes, `cut-parts:${step.id}:${partId}${tenon.key ? `:${tenon.key}` : ''}`);
      if ((mortise.instance.shape.cuts?.length ?? 0) > count) {
        made++;
        touched.add(mortise.instance);
      }
    }
    const narrowest = Math.min(
      ...[...shaped.layouts.values()].flatMap(layout => layout.segments.flatMap(s => s.tabs.map(([lo, hi]) => hi - lo)))
    );
    const bit = effectivePartCutRelief(step, mortises[0]!.source)?.diameter ?? reliefSetting?.diameter;
    if (bit && narrowest < 3 * bit - kSquare)
      warn(
        `${source.name}'s tabs are ${+narrowest.toFixed(2)} mm wide, under three times the ${bit} mm bit: they may break.`,
        'joint-narrow'
      );
  }
  // One-sided machining: a mortise part with blind joint cuts on both faces would have to be turned over.
  for (const instance of touched) {
    const sides = new Set(
      (instance.shape.cuts ?? []).filter(cut => cut.id.startsWith(`cut-parts:${step.id}:`) && !cut.through).map(cut => cut.side)
    );
    if (sides.size > 1) {
      const name = mortises.find(mortise => mortise.instance === instance)!.source.name;
      warn(
        `${name} gets mortises in both faces, so it has to be turned over to cut them. Use through tabs, or join from one face.`,
        'joint-two-faces'
      );
    }
  }
  if (!made && !refused && step.tools.length && step.targets.length)
    warn(
      'The joint joins nothing: no tenon part’s end meets the top or underside of a mortise part, the face a mortise is cut from.',
      'joint-unresolved'
    );
  return { made, refused };
}
