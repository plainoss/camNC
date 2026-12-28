import { newCadId } from './document';
import { addFaceSketch, setCutDepth } from './features';
import { resolveDrawnPlacements } from './drawnOn';
import { cadCopyName, resolvePartPatterns } from './partPatterns';
import { detachedMirroredPart } from './detachedMirror';
import { rebindDetachedCopyReferences } from './detachedCopyReferences';
import { isJoinedBody } from './extrudeSteps';
import { activeDesign } from './suppression';
import type { CadCut, CadCutDepth, CadDocument, CadFaceRef, CadFeature, CadPart } from './types';

/** A copy keeps the family's features and adds only those explicitly addressed to it. */
export function featuresForCopy(part: CadPart, copyId?: string): CadFeature[] {
  const features = part.features ?? [];
  if (copyId === undefined) return features.filter(feature => !feature.copyId);
  const own = features.filter((feature): feature is CadCut => feature.copyId === copyId && feature.type === 'cut');
  const replacements = new Map<string, CadCut>();
  for (const feature of features) {
    if (feature.type !== 'cut' || feature.copyId) continue;
    const override = own.find(other => other.sketchId === feature.sketchId && other.regionId === feature.regionId);
    if (override) replacements.set(feature.id, override);
  }
  const replaced = new Set([...replacements.values()].map(feature => feature.id));
  return features.flatMap(feature => {
    if ((feature.copyId && feature.copyId !== copyId) || replaced.has(feature.id)) return [];
    // A changed family cut stays in its original place. Children on its floor follow the replacement only in this
    // copy's evaluated projection; saved source IDs and references remain the family's ordinary editable steps.
    const projected = replacements.get(feature.id) ?? feature;
    if (projected.type === 'sketch' && typeof projected.on === 'object') {
      const floor = replacements.get(projected.on.floorOf);
      if (floor) return [{ ...projected, on: { floorOf: floor.id } }];
    }
    return [projected];
  });
}

export function addCopyFaceSketch(
  document: CadDocument,
  partId: string,
  copyId: string,
  on: CadFaceRef
): { document: CadDocument; sketchId: string } {
  const part = document.parts.find(part => part.id === partId);
  if (!part?.copies?.some(copy => copy.id === copyId))
    throw new Error('This copy is not present. Restore its pattern count before sketching on it.');
  if (typeof on === 'object') {
    const floor = part.features?.find(feature => feature.type === 'cut' && feature.id === on.floorOf);
    if (!floor || (floor.copyId && floor.copyId !== copyId)) throw new Error('This pocket floor belongs to another copy.');
  }
  const added = addFaceSketch(document, partId, on);
  return {
    sketchId: added.sketchId,
    document: {
      ...added.document,
      parts: added.document.parts.map(part =>
        part.id !== partId
          ? part
          : {
              ...part,
              features: part.features?.map(feature =>
                feature.type === 'sketch' && feature.sketch.id === added.sketchId ? { ...feature, copyId } : feature
              ),
            }
      ),
    },
  };
}

/** A cut on a family's existing region may also target just one copy. */
export function setCopyCutDepth(
  document: CadDocument,
  partId: string,
  copyId: string,
  sketchId: string,
  regionId: string,
  depth: CadCutDepth,
  expression?: string
): CadDocument {
  const part = document.parts.find(part => part.id === partId);
  if (!part?.copies?.some(copy => copy.id === copyId))
    throw new Error('This copy is not present. Restore its pattern count before cutting it.');
  const sketch = part.features?.find(feature => feature.type === 'sketch' && feature.sketch.id === sketchId);
  if (sketch?.copyId && sketch.copyId !== copyId) throw new Error('This sketch belongs to another copy.');
  const existing = part.features?.find(
    feature => feature.type === 'cut' && feature.copyId === copyId && feature.sketchId === sketchId && feature.regionId === regionId
  );
  if (existing)
    return {
      ...document,
      parts: document.parts.map(candidate =>
        candidate.id !== partId
          ? candidate
          : {
              ...candidate,
              features: candidate.features?.map(feature => {
                if (feature.id !== existing.id || feature.type !== 'cut') return feature;
                const { depthExpression: _expression, suppressed: _suppressed, ...cut } = feature;
                return { ...cut, depth, ...(depth !== 'through' && expression && { depthExpression: expression }) };
              }),
            }
      ),
    };
  // Let the normal cut API keep its validation and ordering, then give only the new feature its explicit target.
  const before = new Set(part.features?.map(feature => feature.id));
  const withoutFamilyCut: CadDocument = {
    ...document,
    parts: document.parts.map(candidate =>
      candidate.id !== partId
        ? candidate
        : {
            ...candidate,
            features: candidate.features?.filter(
              feature => feature.type !== 'cut' || feature.sketchId !== sketchId || feature.regionId !== regionId
            ),
          }
    ),
  };
  const added = setCutDepth(withoutFamilyCut, partId, sketchId, regionId, depth, expression);
  const updated = added.parts.find(candidate => candidate.id === partId)!;
  const created = updated.features!.find(feature => !before.has(feature.id))!;
  const familyAt =
    part.features?.findIndex(
      feature => feature.type === 'cut' && !feature.copyId && feature.sketchId === sketchId && feature.regionId === regionId
    ) ?? -1;
  const insertAt = familyAt < 0 ? (part.features?.length ?? 0) : familyAt + 1;
  return {
    ...document,
    parts: document.parts.map(candidate =>
      candidate.id !== partId
        ? candidate
        : {
            ...candidate,
            features: [
              ...(candidate.features ?? []).slice(0, insertAt),
              { ...created, copyId },
              ...(candidate.features ?? []).slice(insertAt),
            ],
          }
    ),
  };
}

/** Detach snapshots the current local sketch and placement; it carries no link back to the family. */
export function detachPartCopy(
  given: CadDocument,
  partId: string,
  copyId: string,
  name?: string
): { document: CadDocument; partId: string } | { error: string } {
  const document = resolvePartPatterns(resolveDrawnPlacements(given).document);
  const source = document.parts.find(part => part.id === partId);
  const index = source?.copies?.findIndex(copy => copy.id === copyId) ?? -1;
  if (!source || index < 0) return { error: 'This copy is not present. Restore its pattern count before detaching it.' };
  const active = activeDesign(document);
  const byId = new Map(active.parts.map(part => [part.id, part]));
  for (const body of active.parts) {
    if (!isJoinedBody(active, body)) continue;
    let target = body.addTo;
    const seen = new Set<string>();
    // Joined bodies inherit the source's copies but aren't in its sketch. Cloning that sketch would drop material.
    // Follow Add parents too, without looping on a malformed chain, if a joined body is itself used as an Add target.
    while (target && !seen.has(target)) {
      if (target === partId)
        return { error: 'This part has active joined bodies. Suppress or remove those Add steps before detaching a copy.' };
      seen.add(target);
      target = byId.get(target)?.addTo;
    }
  }
  const copy = source.copies![index]!;
  const detached: CadPart = structuredClone(source);
  detached.name = name?.trim() || cadCopyName(source, index);
  detached.features = featuresForCopy(source, copyId).map(feature => {
    const { copyId: _copy, removedBy: _removedBy, ...rest } = feature;
    return rest;
  });
  delete detached.copies;
  delete detached.pattern;
  delete detached.drawnOn;
  delete detached.moved;
  delete detached.sketchOf;
  delete detached.faceProfile;
  delete detached.addTo;
  delete detached.remove;
  delete detached.suppressed;
  if (copy.placement) detached.placement = structuredClone(copy.placement);
  else delete detached.placement;
  const ids = new Map<string, string>();
  const collect = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    if ('id' in value && typeof value.id === 'string') ids.set(value.id, newCadId());
    for (const child of Object.values(value)) collect(child);
  };
  collect(detached);
  for (const id of ids.keys())
    if (id.endsWith(':origin') && ids.has(id.slice(0, -':origin'.length))) ids.set(id, `${ids.get(id.slice(0, -':origin'.length))}:origin`);
  const ordered = [...ids.keys()].sort((a, b) => b.length - a.length);
  const remap = (value: unknown, key = ''): unknown => {
    if (typeof value === 'string') {
      if (key === 'name' || key === 'label' || key === 'expression' || key.endsWith('Expression')) return value;
      if (ids.has(value)) return ids.get(value)!;
      // Region signatures contain their sketch and curve IDs separated by CAD punctuation.
      return ordered.reduce(
        (text, id) =>
          text.replace(new RegExp(`(?<![A-Za-z0-9_-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-])`, 'g'), ids.get(id)!),
        value
      );
    }
    if (Array.isArray(value)) return value.map(item => remap(item, key));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, remap(item, key)]));
    return value;
  };
  const reflected = copy.mirrored ? detachedMirroredPart(document, source, copy, name) : null;
  if (reflected && 'error' in reflected) return reflected;
  const part = reflected ?? (remap(detached) as CadPart);
  let parts = document.parts.map(candidate => {
    if (candidate.id !== partId) return candidate;
    const next = {
      ...candidate,
      copies: candidate.copies!.filter(copy => copy.id !== copyId),
      features: candidate.features?.filter(feature => feature.copyId !== copyId),
    };
    if (copy.pattern && next.pattern && copyId.startsWith(`${copy.pattern}:`)) {
      const suffix = copyId.slice(copy.pattern.length + 1);
      const grid = /^(\d+)\.(\d+)$/.exec(suffix);
      if (grid) {
        const k = Number(grid[1]),
          row = Number(grid[2]);
        if (Number.isInteger(k) && k >= 0 && Number.isInteger(row) && row >= 1) {
          const merged = [...(next.pattern.skipped ?? []), [k, row] as [number, number]].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
          next.pattern = {
            ...next.pattern,
            skipped: merged.filter((at, index) => index === 0 || at[0] !== merged[index - 1]![0] || at[1] !== merged[index - 1]![1]),
          };
        }
      } else {
        const logical = Number(suffix);
        if (Number.isInteger(logical) && logical >= 1)
          next.pattern = { ...next.pattern, excluded: [...new Set([...(next.pattern.excluded ?? []), logical])].sort((a, b) => a - b) };
      }
    }
    return next;
  });
  const at = parts.findIndex(candidate => candidate.id === partId);
  parts = [...parts.slice(0, at + 1), part, ...parts.slice(at + 1)];
  const next = {
    ...document,
    revision: given.revision + 1,
    parts,
    ...(document.partCuts && {
      partCuts: document.partCuts.map(cut => {
        const follow = (references: string[]) => [
          ...new Set(
            references.flatMap(reference =>
              reference === `${partId}:${copyId}` ? [part.id] : reference === partId ? [reference, part.id] : [reference]
            )
          ),
        ];
        return { ...cut, tools: follow(cut.tools), targets: follow(cut.targets) };
      }),
    }),
    ...(document.folders && {
      folders: document.folders.map(folder =>
        !folder.partIds.includes(partId)
          ? folder
          : {
              ...folder,
              partIds: parts.filter(candidate => folder.partIds.includes(candidate.id) || candidate.id === part.id).map(part => part.id),
            }
      ),
    }),
  };
  const rebound = rebindDetachedCopyReferences(next, partId, copyId, part, ids, !!copy.mirrored);
  return 'error' in rebound ? rebound : { document: rebound.document, partId: part.id };
}
