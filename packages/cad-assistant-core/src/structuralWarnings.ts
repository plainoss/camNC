import {
  activeDesign,
  cadCopyName,
  cadPartReferenceMatches,
  isCadBody,
  physicalJoinedCopies,
  type CadDocument,
  type CadPart,
} from '@wbcnc/cad';
import type { CadReport, CadReportIssue } from '@wbcnc/cad-script';

type Body = NonNullable<CadReport['assembly']>['parts'][number];
const round = (value: number) => Math.round(value);
/**
 * Close enough to be held: an inset door's reveal, a shelf's clearance between sides on pins or a drawer's running gap
 * are a few millimetres, so only a part farther than this from every other part counts as touching nothing.
 */
const kHeldWithin = 5;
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

function isBodyJoined(
  owner: BodyOwner,
  activeCuts: readonly NonNullable<CadDocument['partCuts']>[number][],
  activePartIds: ReadonlySet<string>,
  constructionJoinedKeys: ReadonlySet<string>
): boolean {
  const { part, copyId } = owner;
  if (constructionJoinedKeys.has(`${part.id}:${copyId ?? ''}`)) return true;
  if (
    !copyId &&
    part.drawnOn &&
    'partId' in part.drawnOn.on &&
    part.drawnOn.on.partId !== part.id &&
    activePartIds.has(part.drawnOn.on.partId)
  )
    return true;
  if (part.addTo && activePartIds.has(part.addTo)) return true;
  return activeCuts.some(
    cut => cadPartReferenceMatches(cut.targets, part.id, copyId) || cadPartReferenceMatches(cut.tools, part.id, copyId)
  );
}

/** Rough physical sanity from placed boxes and assembly connections: floating, unjoined elevated, tipping, or thin parts. */
export function structuralWarnings(report: CadReport, document?: CadDocument): CadReportIssue[] {
  const bodies = report.assembly?.parts ?? [];
  if (!bodies.length) return [];
  const warnings: CadReportIssue[] = [];
  const low = [0, 1, 2].map(axis => Math.min(...bodies.map(body => body.at[axis]!)));
  const high = [0, 1, 2].map(axis => Math.max(...bodies.map(body => body.at[axis]! + body.size[axis]!)));
  if (bodies.length > 1)
    for (const body of bodies)
      if (!bodies.some(other => other !== body && touches(body, other)))
        warnings.push({
          code: 'floating-part',
          part: body.name,
          message: `${body.name} touches no other part, so nothing holds it. Move it onto or into a neighbouring part and join it.`,
        });
  if (bodies.length > 1 && document) {
    const active = physicalJoinedCopies(activeDesign(document));
    const activePartIds = new Set(active.parts.filter(part => isCadBody(active, part)).map(part => part.id));
    const activeCuts = active.partCuts ?? [];
    const owners = assemblyBodyOwners(active);
    const constructionJoinedKeys = constructionJoinedBodies(active);
    for (const body of bodies) {
      if (body.at[2]! <= low[2]! + 1) continue;
      const matched = owners.get(body.name);
      if (!matched?.length) continue;
      if (!matched.some(owner => isBodyJoined(owner, activeCuts, activePartIds, constructionJoinedKeys)))
        warnings.push({
          code: 'unjoined-part',
          part: body.name,
          message: `${body.name} sits above the base without any joint, housing, or face attachment to hold it. Join it with d.joint or d.subtract, or attach it to a supporting face with drawOn.`,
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
