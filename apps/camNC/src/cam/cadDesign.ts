import {
  cloneCadDocumentWithFreshIds,
  designGeometryKey,
  parseCamncProjectFile,
  studioCutParts,
  type CadDocument,
  type CadSolveResult,
  type EvaluatedCadPart,
} from '@wbcnc/cad';
import { solveCadDocument } from '@/lib/cad/solveCad';
import { carryDesignTabs } from './designTabAnchors';
import { missingNativeHoleChoices } from './holeChoices';
import { createBlankPartStudio, updateJobForModel, type CamJobV1, type PartStudioV1, type ProjectDesignV1 } from './jobDb';
import { asMilled } from './millSide';

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
// The revision counts edits, not content; durable optimistic guards still compare exact snapshots below.
const sameDesignContent = (a: CadDocument | null | undefined, b: CadDocument | null | undefined) =>
  same(a && { ...a, revision: 0 }, b && { ...b, revision: 0 });

const uniqueStudioName = (desired: string, studios: readonly PartStudioV1[]): string => {
  const used = new Set(studios.map(s => s.name));
  if (!used.has(desired)) return desired;
  let k = 2;
  while (used.has(`${desired} (${k})`)) k++;
  return `${desired} (${k})`;
};

/** A draft is recoverable after reload; it never changes the geometry CAM has accepted. */
export async function saveDesignDraft(base: CamJobV1, document: CadDocument, expectedDraft?: CadDocument): Promise<CamJobV1> {
  if (!base.design) throw new Error('This design is no longer open.');
  const baseStudio = base.design.studios.find(studio => studio.id === document.id);
  if (!baseStudio) throw new Error('This design is no longer open.');
  const expected = expectedDraft ?? baseStudio.draft;
  const saved = await updateJobForModel(base, current => {
    if (!current.design) return null;
    const idx = current.design.studios.findIndex(studio => studio.id === document.id);
    if (idx < 0 || !same(current.design.studios[idx]!.draft, expected)) return null;
    const studios = current.design.studios.slice();
    const prevStudio = studios[idx]!;
    const studioName = document.name.trim() || prevStudio.name;
    studios[idx] = { ...prevStudio, name: studioName, draft: document };
    const singleStudio = studios.length === 1;
    return {
      ...current,
      ...(singleStudio && { name: document.name, fileName: document.name }),
      design: { ...current.design, studios },
    };
  });
  if (!saved) {
    const error = new Error('This design changed in another view. Your local sketch is kept; save a copy or use the saved sketch.');
    error.name = 'CadDraftConflict';
    throw error;
  }
  return saved;
}

/** Accept valid sketches across all studios as a new CAM revision, preserving settings and references by permanent ID. */
export async function acceptDesign(base: CamJobV1, activeDocument?: CadDocument): Promise<CamJobV1> {
  if (!base.design) throw new Error('This job is not a native design.');
  const candidateStudios = base.design.studios.map(studio =>
    activeDocument && studio.id === activeDocument.id
      ? { ...studio, name: activeDocument.name.trim() || studio.name, draft: activeDocument }
      : studio
  );
  const multiStudio = candidateStudios.length > 1;

  const solvedStudios: Array<{
    studio: PartStudioV1;
    solved: CadSolveResult | null;
    toCut: ReturnType<typeof studioCutParts>;
  }> = [];
  for (const studio of candidateStudios) {
    const isBlankTab = multiStudio && studio.draft.parts.every(p => !p.sketch.entities.some(e => e.type !== 'point'));
    if (isBlankTab) {
      solvedStudios.push({ studio, solved: null, toCut: [] });
      continue;
    }
    const solved = await solveCadDocument(studio.draft);
    if (solved.status !== 'solved') {
      const reason =
        solved.diagnostics.find(d => d.severity === 'error')?.message || 'Draw at least one closed part before continuing to Boards.';
      throw new Error(multiStudio ? `${studio.name}: ${reason}` : reason);
    }
    solvedStudios.push({ studio, solved, toCut: studioCutParts(solved) });
  }

  const allToCut = solvedStudios.flatMap(entry => entry.toCut);
  if (allToCut.length === 0) {
    throw new Error('Draw at least one closed part before continuing to Boards.');
  }

  const beforeSolves = await Promise.all(
    base.design.studios.flatMap(studio => (studio.accepted ? [solveCadDocument(studio.accepted)] : []))
  );
  const cut: EvaluatedCadPart[] = allToCut.map(entry => entry.part);
  // Keyed as milled: a part that now lies turned over is another program, so a sheet cut the other way up no longer matches.
  const partGeometryKeys = Object.fromEntries(
    await Promise.all(cut.map(async part => [part.partId, await designGeometryKey(asMilled(part))]))
  );

  const saved = await updateJobForModel(base, current => {
    if (!current.design) return null;
    if (
      current.design.studios.length !== base.design!.studios.length ||
      !current.design.studios.every(
        (studio, i) => studio.id === base.design!.studios[i]!.id && same(studio.draft, base.design!.studios[i]!.draft)
      )
    ) {
      return null;
    }

    const known = new Map(current.parts.map(p => [p.id, p]));
    const nativeParts = allToCut.map(({ part: p, names }) => ({
      id: p.partId,
      name: p.name,
      quantity: names.length,
      milled: known.get(p.partId)?.milled ?? true,
    }));
    // Missing part records remain available to repair existing board references.
    const ids = new Set(nativeParts.map(p => p.id));
    const holeChoiceIssues = missingNativeHoleChoices(cut, current.plan?.holes);
    const acceptedGeometry = { ...current, design: { ...current.design, partGeometryKeys } };
    const boardSourceKeys = Object.fromEntries(
      (current.boards ?? []).map(board => [
        board.id,
        boardGeometryKey(
          acceptedGeometry,
          board.items.filter(id => !current.plan?.leaveOut?.includes(id)).map(id => id.split('#')[0]!)
        ),
      ])
    );

    let anyAcceptedChanged = false;
    const nextStudios: PartStudioV1[] = solvedStudios.map(({ studio, solved, toCut }) => {
      const nextDocument = solved?.document ?? studio.draft;
      const nextAccepted = toCut.length > 0 && solved ? solved.document : undefined;
      const changed = !sameDesignContent(studio.accepted, nextAccepted);
      if (changed) anyAcceptedChanged = true;
      return {
        id: studio.id,
        name: nextDocument.name.trim() || studio.name,
        draft: nextDocument,
        ...(nextAccepted && { accepted: nextAccepted }),
        acceptedRevision: studio.acceptedRevision + (changed ? 1 : 0),
      };
    });

    const afterSolves = solvedStudios.flatMap(entry => (entry.toCut.length > 0 && entry.solved ? [entry.solved] : []));
    const activeStudio =
      activeDocument && nextStudios.some(s => s.id === activeDocument.id) ? activeDocument.id : current.design.activeStudioId;
    const single = nextStudios.length === 1;
    const firstDocName = nextStudios[0]!.draft.name;

    return {
      ...current,
      ...(single && { name: firstDocName, fileName: firstDocName }),
      readError: undefined,
      parts: [...nativeParts, ...current.parts.filter(p => !ids.has(p.id))],
      // CAD origin changes are not layout commands: the saved CAM positions remain authoritative.
      boards: carryDesignTabs(current.boards, beforeSolves, afterSolves, boardSourceKeys),
      design: {
        studios: nextStudios,
        activeStudioId: nextStudios.some(s => s.id === activeStudio) ? activeStudio : nextStudios[0]!.id,
        acceptedRevision: current.design.acceptedRevision + (anyAcceptedChanged ? 1 : 0),
        partGeometryKeys,
        ...(holeChoiceIssues.length && { holeChoiceIssues }),
      },
    };
  });
  if (!saved) throw new Error('This design changed while it was being solved. Reopen it before accepting changes.');
  return saved;
}

/** Commit project-level metadata/tab changes via the atomic model guard. */
async function updateProjectDesign(
  base: CamJobV1,
  update: (current: CamJobV1, design: ProjectDesignV1) => CamJobV1 | null
): Promise<CamJobV1> {
  const saved = await updateJobForModel(base, current => {
    if (!current.design) return null;
    return update(current, current.design);
  });
  if (!saved) throw new Error('This project changed while updating tabs. Reopen it and try again.');
  return saved;
}

export async function addPartStudio(base: CamJobV1, name?: string): Promise<{ job: CamJobV1; studio: PartStudioV1 }> {
  let created: PartStudioV1 | undefined;
  const job = await updateProjectDesign(base, (current, design) => {
    const nextName = uniqueStudioName(name?.trim() || `Part Studio ${design.studios.length + 1}`, design.studios);
    created = createBlankPartStudio(nextName);
    return {
      ...current,
      design: {
        ...design,
        studios: [...design.studios, created],
        activeStudioId: created.id,
      },
    };
  });
  return { job, studio: created! };
}

export async function duplicatePartStudio(base: CamJobV1, studioId: string): Promise<{ job: CamJobV1; studio: PartStudioV1 }> {
  let created: PartStudioV1 | undefined;
  const job = await updateProjectDesign(base, (current, design) => {
    const source = design.studios.find(s => s.id === studioId);
    if (!source) return null;
    const nextName = uniqueStudioName(`${source.name} copy`, design.studios);
    const clonedDraft = cloneCadDocumentWithFreshIds(source.draft, nextName);
    created = { id: clonedDraft.id, name: nextName, draft: clonedDraft, acceptedRevision: 0 };
    const idx = design.studios.findIndex(s => s.id === studioId);
    const studios = design.studios.slice();
    studios.splice(idx + 1, 0, created);
    return {
      ...current,
      design: { ...design, studios, activeStudioId: created.id },
    };
  });
  return { job, studio: created! };
}

export async function renamePartStudio(base: CamJobV1, studioId: string, name: string): Promise<CamJobV1> {
  const trimmed = name.trim();
  if (!trimmed) throw new Error('Enter a Part Studio name.');
  return updateProjectDesign(base, (current, design) => {
    const idx = design.studios.findIndex(s => s.id === studioId);
    if (idx < 0) return null;
    const studios = design.studios.slice();
    const prev = studios[idx]!;
    studios[idx] = {
      ...prev,
      name: trimmed,
      draft: { ...prev.draft, name: trimmed },
      ...(prev.accepted && { accepted: { ...prev.accepted, name: trimmed } }),
    };
    const single = studios.length === 1;
    return {
      ...current,
      ...(single && { name: trimmed, fileName: trimmed }),
      design: { ...design, studios },
    };
  });
}

export async function setActivePartStudio(base: CamJobV1, studioId: string): Promise<CamJobV1> {
  return updateProjectDesign(base, (current, design) => {
    if (design.activeStudioId === studioId || !design.studios.some(s => s.id === studioId)) return current;
    return { ...current, design: { ...design, activeStudioId: studioId } };
  });
}

/** Delete a Part Studio tab (refuses removing the last tab). Rebuilds accepted geometry if accepted parts were removed. */
export async function deletePartStudio(base: CamJobV1, studioId: string): Promise<CamJobV1> {
  if (!base.design) throw new Error('This job is not a native design.');
  const target = base.design.studios.find(s => s.id === studioId);
  if (!target) throw new Error('This Part Studio no longer exists.');
  if (base.design.studios.length <= 1) throw new Error('Keep at least one Part Studio in the project.');

  const remaining = base.design.studios.filter(s => s.id !== studioId);
  const removedAcceptedIds = new Set(
    target.accepted ? studioCutParts(await solveCadDocument(target.accepted)).map(e => e.part.partId) : []
  );

  return updateProjectDesign(base, (current, design) => {
    const studios = current.design!.studios.filter(s => s.id !== studioId);
    if (studios.length === 0) return null;
    const activeStudioId = design.activeStudioId === studioId ? remaining[0]!.id : design.activeStudioId;
    const nextKeys = { ...design.partGeometryKeys };
    for (const partId of removedAcceptedIds) delete nextKeys[partId];
    const remainingIssues = design.holeChoiceIssues?.filter(issue => !removedAcceptedIds.has(issue.partId));
    const { holeChoiceIssues: _dropped, ...restDesign } = design;
    return {
      ...current,
      design: {
        ...restDesign,
        studios,
        activeStudioId: studios.some(s => s.id === activeStudioId) ? activeStudioId : studios[0]!.id,
        acceptedRevision: design.acceptedRevision + (removedAcceptedIds.size > 0 ? 1 : 0),
        partGeometryKeys: nextKeys,
        ...(remainingIssues?.length ? { holeChoiceIssues: remainingIssues } : {}),
      },
    };
  });
}

/** Append 1..N studios parsed from an external `.json` design/project file, cloning all IDs freshly. */
export async function importPartStudioTabs(base: CamJobV1, rawJson: unknown): Promise<{ job: CamJobV1; added: PartStudioV1[] }> {
  const project = parseCamncProjectFile(rawJson);
  const added: PartStudioV1[] = [];
  const job = await updateProjectDesign(base, (current, design) => {
    const existing = design.studios.slice();
    for (const rawStudio of project.studios) {
      const nextName = uniqueStudioName(rawStudio.name.trim() || `Part Studio ${existing.length + 1}`, existing);
      const cloned = cloneCadDocumentWithFreshIds(rawStudio, nextName);
      const tab: PartStudioV1 = { id: cloned.id, name: nextName, draft: cloned, acceptedRevision: 0 };
      existing.push(tab);
      added.push(tab);
    }
    return {
      ...current,
      design: {
        ...design,
        studios: existing,
        activeStudioId: added[0]!.id,
      },
    };
  });
  return { job, added };
}

export async function renameProject(base: CamJobV1, name: string): Promise<CamJobV1> {
  const trimmed = name.trim();
  if (!trimmed) throw new Error('Enter a project name.');
  return updateProjectDesign(base, (current, design) => {
    if (design.studios.length === 1) {
      const only = design.studios[0]!;
      return {
        ...current,
        name: trimmed,
        fileName: trimmed,
        design: {
          ...design,
          studios: [{ ...only, name: trimmed, draft: { ...only.draft, name: trimmed } }],
        },
      };
    }
    return { ...current, name: trimmed, fileName: trimmed };
  });
}

export const isStudioDirty = (studio: PartStudioV1) => !sameDesignContent(studio.draft, studio.accepted);

export const hasDesignDraft = (job: CamJobV1) => !!job.design && job.design.studios.some(isStudioDirty);

/** Physical stock depends on accepted geometry content, so a true revert can use its original remaining programs. */
export function boardGeometryKey(job: CamJobV1, partIds: string[]): string | undefined {
  if (!job.design) return undefined;
  const keys = job.design.partGeometryKeys;
  const unique = [...new Set(partIds)].sort();
  return JSON.stringify(unique.map(id => [id, keys[id] ?? null]));
}
