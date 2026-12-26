import {
  activeDesign,
  applyCadVariables,
  cadFolderForPart,
  cadPartReferenceOwner,
  evaluateCadDocument,
  physicalJoinedCopies,
  resolveDatumPlanes,
  resolveDrawnPlacements,
  resolveExtrudeSteps,
  resolvePartPatterns,
  resolveUpTo,
  solveCadDocumentNow,
  type CadDocument,
} from '@wbcnc/cad';
import { hasDrawnGeometry } from './stabilityGeometry';

export const kRootFolderKey = '__root__';

export const instanceKey = (partId: string, copyId?: string): string => `${partId}:${copyId ?? ''}`;

export interface DiffScope {
  allInScope: boolean;
  touchedPartIds: Set<string>;
  touchedStepIds: Set<string>;
  touchedFolderKeys: Set<string>;
  baseActive?: CadDocument;
}

export const canonicalJson = (value: unknown): string =>
  JSON.stringify(value, (key, item) => {
    // Strip solver-derived cached geometry fields that may differ in precision or presence between saved JSON and solved output.
    if (key === 'usedPoints' || key === 'faceEdges') return undefined;
    if (typeof item === 'number') return Math.round(item * 1e3) / 1e3;
    return item;
  });

export function resolveBaseForDiff(base: CadDocument, useSketchSolver: boolean): CadDocument {
  if (useSketchSolver) {
    try {
      const solved = solveCadDocumentNow(base);
      if (solved.status === 'solved') {
        return physicalJoinedCopies(activeDesign(solved.document));
      }
    } catch {
      // PlaneGCS may not be initialized in synthetic unit tests; fall back to variable/placement resolution below.
    }
  }
  const basePrepared = resolveUpTo(resolveDatumPlanes(applyCadVariables(resolveExtrudeSteps(base))));
  const baseEvaluated = evaluateCadDocument(basePrepared);
  const baseResolved = resolvePartPatterns(resolveDrawnPlacements(basePrepared, baseEvaluated.parts).document);
  return physicalJoinedCopies(activeDesign(baseResolved));
}

export function computeDiffScope(base: CadDocument | undefined, active: CadDocument): DiffScope {
  const baseHasGeometry = Boolean(base && base.parts.some(hasDrawnGeometry));
  if (!baseHasGeometry || !base) {
    return {
      allInScope: true,
      touchedPartIds: new Set(active.parts.map(p => p.id)),
      touchedStepIds: new Set((active.partCuts ?? []).map(s => s.id)),
      touchedFolderKeys: new Set([kRootFolderKey, ...(active.folders ?? []).map(f => f.id)]),
    };
  }

  let baseActive = resolveBaseForDiff(base, false);
  let basePartJson = new Map(baseActive.parts.map(p => [p.id, canonicalJson(p)]));
  // If an existing part differs (e.g. raw unsolved saved JSON whose variable-driven sketch constraints moved during solve),
  // solve base on the same footing once before classifying untouched parts as modified.
  const existingPartDiffers = active.parts.some(part => {
    const prev = basePartJson.get(part.id);
    return prev !== undefined && prev !== canonicalJson(part);
  });
  if (existingPartDiffers) {
    baseActive = resolveBaseForDiff(base, true);
    basePartJson = new Map(baseActive.parts.map(p => [p.id, canonicalJson(p)]));
  }
  const baseStepJson = new Map((baseActive.partCuts ?? []).map(s => [s.id, canonicalJson(s)]));
  const activePartById = new Map(active.parts.map(p => [p.id, p]));
  const activeStepIds = new Set((active.partCuts ?? []).map(s => s.id));
  const activeFolderIds = new Set((active.folders ?? []).map(f => f.id));

  const touchedPartIds = new Set<string>();
  const touchedStepIds = new Set<string>();
  const touchedFolderKeys = new Set<string>();

  const markSurvivingPart = (partId: string) => {
    if (!activePartById.has(partId)) return;
    touchedPartIds.add(partId);
    touchedFolderKeys.add(cadFolderForPart(active, partId)?.id ?? kRootFolderKey);
  };

  for (const part of active.parts) {
    const baseFolderKey = basePartJson.has(part.id) ? (cadFolderForPart(baseActive, part.id)?.id ?? kRootFolderKey) : undefined;
    const activeFolderKey = cadFolderForPart(active, part.id)?.id ?? kRootFolderKey;
    if (basePartJson.get(part.id) !== canonicalJson(part) || (baseFolderKey !== undefined && baseFolderKey !== activeFolderKey)) {
      markSurvivingPart(part.id);
      if (baseFolderKey && (baseFolderKey === kRootFolderKey || activeFolderIds.has(baseFolderKey))) {
        touchedFolderKeys.add(baseFolderKey);
      }
    }
  }

  // Deleted parts (e.g. removing a bridging rail): detect before checking surviving partCuts so steps referencing deleted parts are marked touched too.
  const deletedPartIds = new Set<string>();
  for (const basePart of baseActive.parts) {
    if (activePartById.has(basePart.id)) continue;
    deletedPartIds.add(basePart.id);
    const baseFolderId = cadFolderForPart(baseActive, basePart.id)?.id;
    if (!baseFolderId) touchedFolderKeys.add(kRootFolderKey);
    else if (activeFolderIds.has(baseFolderId)) touchedFolderKeys.add(baseFolderId);
  }
  if (deletedPartIds.size > 0) {
    for (const part of active.parts) {
      const drawnHost = part.drawnOn && 'partId' in part.drawnOn.on ? part.drawnOn.on.partId : undefined;
      if ((part.addTo && deletedPartIds.has(part.addTo)) || (drawnHost && deletedPartIds.has(drawnHost))) {
        markSurvivingPart(part.id);
      }
    }
    for (const baseStep of baseActive.partCuts ?? []) {
      const refs = [...baseStep.targets, ...baseStep.tools];
      if (refs.some(ref => deletedPartIds.has(ref.split(':')[0]!))) {
        for (const ref of refs) markSurvivingPart(ref.split(':')[0]!);
      }
    }
  }

  for (const step of active.partCuts ?? []) {
    const refs = [...step.targets, ...step.tools];
    const refPartChanged = refs.some(ref => {
      const id = ref.split(':')[0]!;
      return touchedPartIds.has(id) || deletedPartIds.has(id);
    });
    if (baseStepJson.get(step.id) !== canonicalJson(step) || refPartChanged) {
      touchedStepIds.add(step.id);
      const stepFolder = active.folders?.find(f => f.partCutIds?.includes(step.id))?.id;
      if (stepFolder) touchedFolderKeys.add(stepFolder);
      for (const ref of refs) {
        const owner = cadPartReferenceOwner(active, ref);
        if (owner) markSurvivingPart(owner.id);
      }
    }
  }

  // Deleted PartCut steps: mark every surviving referenced part and folder as touched so unjoining cannot escape diff-scoping.
  for (const baseStep of baseActive.partCuts ?? []) {
    if (activeStepIds.has(baseStep.id)) continue;
    const baseStepFolder = baseActive.folders?.find(f => f.partCutIds?.includes(baseStep.id))?.id;
    if (baseStepFolder && activeFolderIds.has(baseStepFolder)) touchedFolderKeys.add(baseStepFolder);
    for (const ref of [...baseStep.targets, ...baseStep.tools]) {
      const owner = cadPartReferenceOwner(active, ref);
      if (owner) markSurvivingPart(owner.id);
      else markSurvivingPart(ref.split(':')[0]!);
    }
  }

  // Modified or deleted construction plans: mark surviving members and folders as touched.
  const baseConstructionsById = new Map((baseActive.constructions ?? []).map(plan => [plan.id, canonicalJson(plan)]));
  const activeConstructionsById = new Map((active.constructions ?? []).map(plan => [plan.id, canonicalJson(plan)]));
  for (const plan of [...(active.constructions ?? []), ...(baseActive.constructions ?? [])]) {
    if (baseConstructionsById.get(plan.id) === activeConstructionsById.get(plan.id)) continue;
    if (plan.folderId && activeFolderIds.has(plan.folderId)) touchedFolderKeys.add(plan.folderId);
    for (const member of plan.members) markSurvivingPart(member.partId);
  }

  return { allInScope: false, touchedPartIds, touchedStepIds, touchedFolderKeys, baseActive };
}
