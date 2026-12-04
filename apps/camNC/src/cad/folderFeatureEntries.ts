import { cadFolderForStep, designSteps, type CadDocument } from '@wbcnc/cad';
import type { FeatureEntry } from './FeatureList';

export type ListedFeatureEntry = FeatureEntry | { kind: 'folder'; id: string };

export function folderOfFeature(document: CadDocument, entry: ListedFeatureEntry): string | undefined {
  if (entry.kind === 'folder') return undefined;
  if (entry.kind === 'step') return cadFolderForStep(document, entry.step)?.id;
  if (entry.kind === 'variable') return document.variables?.find(variable => variable.id === entry.id)?.folderId;
  return document.folders?.find(folder => folder.planeIds?.includes(entry.id))?.id;
}

/** Only presentation changes: every real feature keeps its place and participates in rollback while hidden. */
export function folderFeatureEntries(document: CadDocument): ListedFeatureEntry[] {
  const blank = new Set(
    document.parts
      .filter(part => !part.drawnOn && part.sketch.entities.every(entity => entity.type === 'point' && entity.fixed))
      .map(part => part.id)
  );
  const steps: FeatureEntry[] = designSteps(document)
    .filter(step => !blank.has(step.partId))
    .map(step => ({ kind: 'step', step }));
  const entries: ListedFeatureEntry[] = [
    ...(document.variables ?? [])
      .filter(
        variable =>
          !variable.folderId &&
          !(variable.before && steps.some(entry => entry.kind === 'step' && entry.step.id === variable.before)) &&
          !(variable.after && steps.some(entry => entry.kind === 'step' && entry.step.id === variable.after))
      )
      .map(variable => ({ kind: 'variable' as const, id: variable.id })),
    ...(document.planes ?? [])
      .filter(
        plane =>
          !document.folders?.some(folder => folder.planeIds?.includes(plane.id)) &&
          !(plane.after && steps.some(entry => entry.kind === 'step' && entry.step.id === plane.after))
      )
      .map(plane => ({ kind: 'plane' as const, id: plane.id })),
  ];
  // A mate connector comes after the last step of the part it sits on, where it could first be made.
  const lastOfPart = new Map(steps.map(entry => [entry.kind === 'step' ? entry.step.partId : '', entry]));
  const stepIds = new Set(steps.map(entry => (entry.kind === 'step' ? entry.step.id : '')));
  // One made after a step comes after it; one saved without, or whose step is gone, after its part's last step.
  const connectorsAfter = (entry: FeatureEntry) =>
    entry.kind === 'step'
      ? (document.mateConnectors ?? [])
          .filter(connector =>
            connector.after && stepIds.has(connector.after)
              ? connector.after === entry.step.id
              : connector.at.partId === entry.step.partId && lastOfPart.get(entry.step.partId) === entry
          )
          .map(connector => ({ kind: 'connector' as const, id: connector.id }))
      : [];
  const emitted = new Set<string>();
  const emitFolder = (id: string) => {
    if (emitted.has(id)) return;
    emitted.add(id);
    const folder = document.folders!.find(folder => folder.id === id)!;
    entries.push({ kind: 'folder', id });
    for (const variable of document.variables ?? []) if (variable.folderId === id) entries.push({ kind: 'variable', id: variable.id });
    for (const plane of document.planes ?? []) if (folder.planeIds?.includes(plane.id)) entries.push({ kind: 'plane', id: plane.id });
  };
  for (const entry of steps) {
    const folderId = folderOfFeature(document, entry);
    if (folderId) emitFolder(folderId);
    // A variable made while this step was edited comes just before it, as it was made at that point of the design.
    if (entry.kind === 'step')
      for (const variable of document.variables ?? [])
        if (!variable.folderId && variable.before === entry.step.id) entries.push({ kind: 'variable', id: variable.id });
    entries.push(entry);
    // One made by the Variable tool comes just after the step that was last then.
    if (entry.kind === 'step')
      for (const variable of document.variables ?? [])
        if (!variable.folderId && variable.after === entry.step.id) entries.push({ kind: 'variable', id: variable.id });
    // A plane comes after the step that was last when it was made, where it was made.
    if (entry.kind === 'step')
      for (const plane of document.planes ?? [])
        if (plane.after === entry.step.id && !document.folders?.some(folder => folder.planeIds?.includes(plane.id)))
          entries.push({ kind: 'plane', id: plane.id });
    entries.push(...connectorsAfter(entry));
  }
  for (const folder of document.folders ?? []) emitFolder(folder.id);
  // One whose part is gone stays listed, at the end, to be fixed or deleted.
  const listed = new Set(entries.map(entry => (entry.kind === 'step' ? entry.step.id : entry.id)));
  for (const connector of document.mateConnectors ?? [])
    if (!listed.has(connector.id)) entries.push({ kind: 'connector', id: connector.id });
  return entries;
}
