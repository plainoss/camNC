import {
  activeDesign,
  cadCopyName,
  cadDrawnOnSupports,
  cadFolderForPart,
  cadPartReferenceMatches,
  consumedTools,
  effectivePlacement,
  evaluateCadDocument,
  evaluatedPartCopy,
  isCadBody,
  physicalJoinedCopies,
  type CadDocument,
  type CadPart,
  type CadPlacement,
  type EvaluatedCadPart,
} from '@wbcnc/cad';
import type { CadReport, CadReportIssue } from '@wbcnc/cad-script';
import { boxesTouch, seatsInSketchCut, worldBoxOf, type WorldBox } from './stabilityGeometry';

type Body = NonNullable<CadReport['assembly']>['parts'][number];
const round = (value: number) => Math.round(value);
/**
 * Close enough to be held: an inset door's reveal, a shelf's clearance between sides on pins or a drawer's running gap
 * are a few millimetres, so only a part farther than this from every other part counts as touching nothing.
 */
const kHeldWithin = 5;
const kFlushDrawOnTol = 0.05;
const kPinShelfGapMax = 4;
const kPinHoleMaxDim = 12;
const kPinHoleMinDim = 2;

const touches = (a: Body, b: Body, tolerance = kHeldWithin) =>
  [0, 1, 2].every(axis => a.at[axis]! <= b.at[axis]! + b.size[axis]! + tolerance && b.at[axis]! <= a.at[axis]! + a.size[axis]! + tolerance);

interface BodyOwner {
  part: CadPart;
  copyId?: string;
}

function assemblyBodyOwners(active: CadDocument): Map<string, BodyOwner[]> {
  const owners = new Map<string, BodyOwner[]>();
  const add = (name: string, owner: BodyOwner) => {
    const list = owners.get(name);
    if (list) list.push(owner);
    else owners.set(name, [owner]);
  };
  for (const part of active.parts) {
    if (!isCadBody(active, part)) continue;
    add(part.name, { part });
    for (const [index, copy] of (part.copies ?? []).entries()) add(cadCopyName(part, index), { part, copyId: copy.id });
  }
  return owners;
}

function constructionJoinedBodies(active: CadDocument): ReadonlySet<string> {
  const joined = new Set<string>();
  const activeInstanceKeys = new Set<string>();
  for (const part of active.parts) {
    if (!isCadBody(active, part)) continue;
    activeInstanceKeys.add(`${part.id}:`);
    for (const copy of part.copies ?? []) activeInstanceKeys.add(`${part.id}:${copy.id}`);
  }
  const suppressedFolders = new Set((active.folders ?? []).filter(folder => folder.suppressed).map(folder => folder.id));
  for (const plan of active.constructions ?? []) {
    if (plan.folderId && suppressedFolders.has(plan.folderId)) continue;
    const roleKey = new Map<string, string>();
    for (const member of plan.members) {
      const key = `${member.partId}:${member.copyId ?? ''}`;
      if (activeInstanceKeys.has(key)) roleKey.set(member.role, key);
    }
    for (const connection of plan.connections) {
      const connected = [...new Set(connection.roles.map(role => roleKey.get(role)).filter((key): key is string => Boolean(key)))];
      if (connected.length < 2) continue;
      for (const key of connected) joined.add(key);
    }
  }
  return joined;
}

/**
 * Finds horizontal shelves resting between two opposing vertical sides that carry blind shelf-pin holes
 * (e.g. `cupboard()` and pin-supported bookcases), returning each shelf body name mapped to its supporting side names.
 */
export function pinSupportedShelfPartners(report: CadReport, active: CadDocument): Map<string, [string, string]> {
  const bodies = report.assembly?.parts ?? [];
  const partners = new Map<string, [string, string]>();
  if (bodies.length < 3) return partners;

  const owners = assemblyBodyOwners(active);
  const reportPartByName = new Map((report.parts ?? []).map(part => [part.name, part]));

  const hasPinHoles = (bodyName: string): boolean => {
    const matched = owners.get(bodyName);
    if (!matched?.length) return false;
    return matched.some(({ part }) => {
      const rp = reportPartByName.get(part.name);
      if (!rp) return false;
      const pinCuts = (rp.cuts ?? []).filter(
        cut =>
          !cut.through && Math.max(cut.size[0]!, cut.size[1]!) <= kPinHoleMaxDim && Math.min(cut.size[0]!, cut.size[1]!) >= kPinHoleMinDim
      );
      return pinCuts.length >= 2;
    });
  };

  for (const shelf of bodies) {
    // Horizontal panel: thickness along Z is smaller than both horizontal extents.
    if (!(shelf.size[2]! <= Math.min(shelf.size[0]!, shelf.size[1]!) + 0.5)) continue;
    const shelfBottom = shelf.at[2]!;
    const shelfTop = shelfBottom + shelf.size[2]!;

    for (const axis of [0, 1] as const) {
      const depthAxis = axis === 0 ? 1 : 0;
      const shelfMin = shelf.at[axis]!;
      const shelfMax = shelfMin + shelf.size[axis]!;
      const shelfDepthMin = shelf.at[depthAxis]!;
      const shelfDepthMax = shelfDepthMin + shelf.size[depthAxis]!;
      const minDepthOverlap = Math.min(shelf.size[depthAxis]!, 20) * 0.5;

      let lowSide: string | undefined;
      let highSide: string | undefined;
      for (const side of bodies) {
        if (side === shelf) continue;
        // Vertical side panel spanning the shelf height and depth.
        if (side.size[2]! <= side.size[axis]! * 2) continue;
        if (side.at[2]! > shelfBottom + 1 || side.at[2]! + side.size[2]! < shelfTop - 1) continue;
        const depthOverlap =
          Math.min(side.at[depthAxis]! + side.size[depthAxis]!, shelfDepthMax) - Math.max(side.at[depthAxis]!, shelfDepthMin);
        if (depthOverlap < minDepthOverlap) continue;
        const gapLo = shelfMin - (side.at[axis]! + side.size[axis]!);
        const gapHi = side.at[axis]! - shelfMax;
        if (gapLo >= -0.5 && gapLo <= kPinShelfGapMax && hasPinHoles(side.name)) lowSide = side.name;
        if (gapHi >= -0.5 && gapHi <= kPinShelfGapMax && hasPinHoles(side.name)) highSide = side.name;
      }
      if (lowSide && highSide) {
        partners.set(shelf.name, [lowSide, highSide]);
        break;
      }
    }
  }
  return partners;
}

/** Bodies that actually participate in at least one produced 2D opening from a PartCut/Joint step. */
function bodiesWithProducedStepCuts(report: CadReport, active: CadDocument): Set<string> | undefined {
  if (!report.steps) return undefined;
  const connected = new Set<string>();
  const bodyNamesForPart = (part: CadPart): string[] => [part.name, ...(part.copies ?? []).map((_, i) => cadCopyName(part, i))];
  const partCutById = new Map((active.partCuts ?? []).map(step => [step.id, step]));

  for (const entry of report.steps) {
    if (entry.kind !== 'partCut' || !entry.cuts.length) continue;
    const step = partCutById.get(entry.stepId);
    if (!step || step.suppressed) continue;
    for (const cut of entry.cuts) {
      const targetPart = active.parts.find(p => p.name === cut.target && step.targets.includes(p.id));
      // stepReport.ts intentionally omits ordinary target family copies, so expand family target references here;
      // tool names are already reported per exact copy in stepReport.ts, so never over-credit unhit sibling tool copies.
      const tNames = targetPart ? bodyNamesForPart(targetPart) : [cut.target];
      for (const name of tNames) connected.add(name);
      connected.add(cut.tool);
    }
  }
  return connected;
}

function isBodyJoined(
  body: Body,
  owner: BodyOwner,
  activeCuts: readonly NonNullable<CadDocument['partCuts']>[number][],
  activePartIds: ReadonlySet<string>,
  constructionJoinedKeys: ReadonlySet<string>,
  producedCutBodies: ReadonlySet<string> | undefined,
  pinSupported: ReadonlyMap<string, [string, string]>,
  bodyByInstanceKey: ReadonlyMap<string, Body>
): boolean {
  const { part, copyId } = owner;
  if (constructionJoinedKeys.has(`${part.id}:${copyId ?? ''}`)) return true;
  if (pinSupported.has(body.name)) return true;
  if (
    !copyId &&
    part.drawnOn &&
    'partId' in part.drawnOn.on &&
    part.drawnOn.on.partId !== part.id &&
    activePartIds.has(part.drawnOn.on.partId)
  ) {
    const hostKey = `${part.drawnOn.on.partId}:${part.drawnOn.on.copyId ?? ''}`;
    const host = bodyByInstanceKey.get(hostKey);
    const touchesHost = Boolean(host && touches(body, host, 0.2));
    if (Math.abs(part.drawnOn.offset) <= kFlushDrawOnTol && touchesHost) return true;
    // Tilted panels (e.g. pitched roofs) positioned via drawOn + rotate still attach when seated flush against the host.
    const hasTurn = Boolean(part.moved && 'turn' in part.moved && part.moved.turn);
    if (hasTurn && touchesHost) return true;
  }
  if (part.addTo && activePartIds.has(part.addTo)) return true;
  if (producedCutBodies !== undefined) return producedCutBodies.has(body.name);
  return activeCuts.some(
    cut => cadPartReferenceMatches(cut.targets, part.id, copyId) || cadPartReferenceMatches(cut.tools, part.id, copyId)
  );
}

/** Rough physical sanity from placed boxes and assembly connections: floating, unjoined elevated, tipping, or thin parts. */
export function structuralWarnings(
  report: CadReport,
  document?: CadDocument,
  evaluatedParts?: readonly EvaluatedCadPart[]
): CadReportIssue[] {
  const bodies = report.assembly?.parts ?? [];
  if (!bodies.length) return [];
  const warnings: CadReportIssue[] = [];
  const low = [0, 1, 2].map(axis => Math.min(...bodies.map(body => body.at[axis]!)));
  const high = [0, 1, 2].map(axis => Math.max(...bodies.map(body => body.at[axis]! + body.size[axis]!)));

  const active = bodies.length > 1 && document ? physicalJoinedCopies(activeDesign(document)) : undefined;
  const consumed = active ? consumedTools(active) : undefined;
  const owners = active ? assemblyBodyOwners(active) : undefined;
  const folderBodyCount = new Map<string, number>();
  const supports = active ? cadDrawnOnSupports(active) : undefined;
  if (active && consumed && supports) {
    for (const part of active.parts) {
      if (!isCadBody(active, part) || consumed.has(part.id)) continue;
      const folderKey = cadFolderForPart(active, part.id)?.id ?? '__root__';
      const baseCount = effectivePlacement(part, supports) ? 1 : 0;
      const copyCount = (part.copies ?? []).filter(copy => Boolean(copy.placement)).length;
      folderBodyCount.set(folderKey, (folderBodyCount.get(folderKey) ?? 0) + baseCount + copyCount);
    }
  }
  const isStandaloneWorkplaneFolder = (body: Body): boolean => {
    if (!active || !owners) return false;
    const z = body.at[2]!;
    const otherZs = bodies.filter(other => other !== body).map(other => other.at[2]!);
    const nearFloor = Math.abs(z) <= 5 || (otherZs.length > 0 && Math.abs(z - Math.min(...otherZs)) <= 5);
    if (!nearFloor) return false;
    const matched = owners.get(body.name);
    if (!matched?.length) return false;
    return matched.every(({ part }) => {
      const folderKey = cadFolderForPart(active, part.id)?.id ?? '__root__';
      return (folderBodyCount.get(folderKey) ?? 0) < 2;
    });
  };

  if (bodies.length > 1)
    for (const body of bodies)
      if (!bodies.some(other => other !== body && touches(body, other)) && !isStandaloneWorkplaneFolder(body))
        warnings.push({
          code: 'floating-part',
          part: body.name,
          message: `${body.name} touches no other part, so nothing holds it. Move it onto or into a neighbouring part and join it.`,
        });
  if (bodies.length > 1 && active && consumed && owners && supports) {
    const activePartIds = new Set(active.parts.filter(part => isCadBody(active, part)).map(part => part.id));
    const activeCuts = active.partCuts ?? [];
    const constructionJoinedKeys = constructionJoinedBodies(active);
    const producedCutBodies = bodiesWithProducedStepCuts(report, active);
    const pinSupported = pinSupportedShelfPartners(report, active);
    const bodyByInstanceKey = new Map<string, Body>();
    for (const body of bodies) {
      const matched = owners.get(body.name);
      if (!matched?.length) continue;
      for (const item of matched) {
        const key = `${item.part.id}:${item.copyId ?? ''}`;
        if (!bodyByInstanceKey.has(key)) bodyByInstanceKey.set(key, body);
      }
    }

    let sketchInstances: Array<{ key: string; shape: EvaluatedCadPart; placement: CadPlacement; box: WorldBox }> | undefined;
    const getSketchInstances = () => {
      if (sketchInstances) return sketchInstances;
      const resolvedParts = evaluatedParts ?? evaluateCadDocument(active).parts;
      const evalByPartId = new Map(resolvedParts.map(p => [p.partId, p]));
      const list: Array<{ key: string; shape: EvaluatedCadPart; placement: CadPlacement; box: WorldBox }> = [];
      for (const part of active.parts) {
        if (!isCadBody(active, part) || consumed.has(part.id)) continue;
        const evalPart = evalByPartId.get(part.id);
        if (!evalPart?.outline.length) continue;
        const basePlacement = effectivePlacement(part, supports);
        if (basePlacement) {
          list.push({ key: `${part.id}:`, shape: evalPart, placement: basePlacement, box: worldBoxOf(evalPart, basePlacement) });
        }
        for (const copy of part.copies ?? []) {
          if (!copy.placement) continue;
          const shape = evaluatedPartCopy(evalPart, copy);
          if (!shape.outline.length) continue;
          list.push({ key: `${part.id}:${copy.id}`, shape, placement: copy.placement, box: worldBoxOf(shape, copy.placement) });
        }
      }
      sketchInstances = list;
      return list;
    };
    const isSeatedInAnySketchCut = (owner: BodyOwner): boolean => {
      const instances = getSketchInstances();
      const myKey = `${owner.part.id}:${owner.copyId ?? ''}`;
      const mine = instances.find(item => item.key === myKey);
      if (!mine) return false;
      return instances.some(
        other =>
          other.key !== myKey &&
          boxesTouch(mine.box, other.box, 0.1) &&
          (seatsInSketchCut(mine.shape, mine.placement, other.shape, other.placement) ||
            seatsInSketchCut(other.shape, other.placement, mine.shape, mine.placement))
      );
    };

    for (const body of bodies) {
      if (body.at[2]! <= low[2]! + 1) continue;
      const matched = owners.get(body.name);
      if (!matched?.length) continue;
      if (
        !matched.some(
          owner =>
            isBodyJoined(
              body,
              owner,
              activeCuts,
              activePartIds,
              constructionJoinedKeys,
              producedCutBodies,
              pinSupported,
              bodyByInstanceKey
            ) || isSeatedInAnySketchCut(owner)
        )
      )
        warnings.push({
          code: 'unjoined-part',
          part: body.name,
          message: `${body.name} sits above the base without any joint or housing to hold it. Join it with d.joint or overlapping d.subtract so it cannot shift or fall out.`,
        });
    }
  }
  const height = high[2]! - low[2]!,
    footprint = Math.min(high[0]! - low[0]!, high[1]! - low[1]!);
  // A lone board is a component, not a freestanding piece.
  if (bodies.length > 1 && footprint > 0 && height / footprint > 3)
    warnings.push({
      code: 'may-tip',
      message: `The piece is ${round(height)} mm tall on a ${round(footprint)} mm footprint (${(height / footprint).toFixed(1)}:1). Freestanding, it can tip: widen or deepen the base, or tell the user it must be fixed to a wall.`,
    });
  for (const body of bodies) {
    const across = Math.max(body.size[0]!, body.size[1]!);
    // Ordinary legs (30 × 30 × 650 mm, about 22:1) are fine; a stick under 25 mm across at more than 25:1 is not.
    if (across < 25 && body.size[2]! / across > 25)
      warnings.push({
        code: 'slender-part',
        part: body.name,
        message: `${body.name} is ${round(body.size[2]!)} mm tall but only ${round(across)} mm across; it may flex or break under load. Thicken it or brace it, or tell the user.`,
      });
  }
  return warnings;
}
