import {
  createCadDocument,
  createCadPart,
  initializeCadSolver,
  parseCamncProjectFile,
  type CadDocument,
  type CamncProjectFileV1,
} from '@wbcnc/cad';
import { editCad, type CadEditResult } from './edit';
import { CadScriptError } from './editExisting';
import type { CadScript } from './editTypes';
import { inspectCadDocument } from './inspect';

export const kMaxProjectStudios = 12;

export interface ProjectEdit {
  /** Sets or overrides the project title shown for the combined Part Studios. */
  name(title: string): void;
  /** Declares a Part Studio built from a fresh blank studio document. */
  studio(name: string, fn: CadScript): void;
  /** Edits an existing Part Studio in the base project by exact ID or case-insensitive name. */
  existingStudio(nameOrId: string, fn: CadScript): void;
  /** Removes an existing Part Studio from the base project by exact ID or case-insensitive name. */
  removeStudio(nameOrId: string): void;
}

export type CadProjectScript = (project: ProjectEdit) => void;

export interface CadProjectScriptDescriptor {
  readonly kind: 'cad-project-script';
  readonly name?: string;
  readonly run: CadProjectScript;
}

export interface CadProjectStudioEditResult {
  id: string;
  name: string;
  result: CadEditResult;
}

export interface CadProjectEditResult {
  ok: boolean;
  project: CamncProjectFileV1;
  studios: CadProjectStudioEditResult[];
  scriptError?: string;
}

export function project(script: CadProjectScript): CadProjectScriptDescriptor;
export function project(name: string, script: CadProjectScript): CadProjectScriptDescriptor;
export function project(nameOrScript: string | CadProjectScript, maybeScript?: CadProjectScript): CadProjectScriptDescriptor {
  if (typeof nameOrScript === 'function') {
    return { kind: 'cad-project-script', run: nameOrScript };
  }
  if (typeof nameOrScript !== 'string' || typeof maybeScript !== 'function') {
    throw new CadScriptError('project(name, p => { ... }) requires a studio builder function.');
  }
  return { kind: 'cad-project-script', name: nameOrScript, run: maybeScript };
}

export function isCadProjectScript(value: unknown): value is CadProjectScriptDescriptor {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { kind?: unknown }).kind === 'cad-project-script' &&
    typeof (value as { run?: unknown }).run === 'function'
  );
}

function createBlankStudioDoc(name: string, preserveFrom?: CadDocument): CadDocument {
  const doc = createCadDocument(name);
  if (preserveFrom) {
    doc.id = preserveFrom.id;
    doc.revision = preserveFrom.revision;
  }
  doc.parts.push(createCadPart('Part 1'));
  return doc;
}

type PlannedOp =
  | { kind: 'studio'; name: string; fn: CadScript }
  | { kind: 'existingStudio'; target: string; fn: CadScript }
  | { kind: 'removeStudio'; target: string };

function findStudioIndex(studios: readonly CadDocument[], nameOrId: string): number {
  const trimmed = nameOrId.trim();
  if (!trimmed) return -1;
  const byId = studios.findIndex(studio => studio.id === trimmed);
  if (byId >= 0) return byId;
  const lower = trimmed.toLowerCase();
  const matches: number[] = [];
  for (let i = 0; i < studios.length; i++) {
    if (studios[i]!.name.trim().toLowerCase() === lower) matches.push(i);
  }
  if (matches.length > 1) {
    throw new CadScriptError(`More than one Part Studio is named "${trimmed}". Use its studio ID.`);
  }
  return matches[0] ?? -1;
}

function emptyInvalidProjectResult(baseProject: CamncProjectFileV1, scriptError: string): CadProjectEditResult {
  return {
    ok: false,
    project: baseProject,
    studios: [],
    scriptError,
  };
}

type ResolvedStudioPlan =
  | { mode: 'edit'; name: string; base: CadDocument; fn: CadScript }
  | { mode: 'keep'; name: string; base: CadDocument };

function buildStudioPlans(baseProject: CamncProjectFileV1, ops: readonly PlannedOp[]): ResolvedStudioPlan[] {
  const hasDeltaOps = ops.some(op => op.kind === 'existingStudio' || op.kind === 'removeStudio');

  if (!hasDeltaOps) {
    const plans: ResolvedStudioPlan[] = [];
    const seenNames = new Set<string>();
    const usedBaseIds = new Set<string>();

    for (const op of ops) {
      if (op.kind !== 'studio') continue;
      const lower = op.name.toLowerCase();
      if (seenNames.has(lower)) {
        throw new CadScriptError(`Duplicate Part Studio name "${op.name}". Give each studio a unique name.`);
      }
      seenNames.add(lower);

      const matched = baseProject.studios.find(studio => !usedBaseIds.has(studio.id) && studio.name.trim().toLowerCase() === lower);
      if (matched) usedBaseIds.add(matched.id);

      plans.push({
        mode: 'edit',
        name: op.name,
        base: createBlankStudioDoc(op.name, matched),
        fn: op.fn,
      });
    }
    return plans;
  }

  const working: Array<{ id: string; name: string; doc: CadDocument; fn?: CadScript; fresh?: boolean }> = baseProject.studios.map(
    studio => ({
      id: studio.id,
      name: studio.name,
      doc: structuredClone(studio),
    })
  );

  const declaredStudios = new Set<string>();
  const touchedTargets = new Set<string>();

  const findWorking = (target: string): number => {
    const docs = working.map(item => item.doc);
    return findStudioIndex(docs, target);
  };

  for (const op of ops) {
    if (op.kind === 'removeStudio') {
      const idx = findWorking(op.target);
      if (idx < 0) {
        const available = working.map(item => `"${item.name}"`).join(', ') || '(none)';
        throw new CadScriptError(`Unknown Part Studio "${op.target}" in removeStudio(). Available: ${available}.`);
      }
      const targetId = working[idx]!.id;
      if (touchedTargets.has(targetId)) {
        throw new CadScriptError(`Part Studio "${working[idx]!.name}" is modified multiple times in the same script.`);
      }
      touchedTargets.add(targetId);
      working.splice(idx, 1);
      continue;
    }

    if (op.kind === 'existingStudio') {
      const idx = findWorking(op.target);
      if (idx < 0) {
        const available = working.map(item => `"${item.name}"`).join(', ') || '(none)';
        throw new CadScriptError(`Unknown Part Studio "${op.target}" in existingStudio(). Available: ${available}.`);
      }
      const targetId = working[idx]!.id;
      if (touchedTargets.has(targetId)) {
        throw new CadScriptError(`Part Studio "${working[idx]!.name}" is modified multiple times in the same script.`);
      }
      touchedTargets.add(targetId);
      declaredStudios.add(working[idx]!.name.trim().toLowerCase());
      working[idx] = { ...working[idx]!, fn: op.fn };
      continue;
    }

    const lower = op.name.toLowerCase();
    if (declaredStudios.has(lower)) {
      throw new CadScriptError(`Duplicate Part Studio name "${op.name}". Give each studio a unique name.`);
    }
    declaredStudios.add(lower);

    const idx = findWorking(op.name);
    if (idx >= 0) {
      const existing = working[idx]!;
      if (touchedTargets.has(existing.id)) {
        throw new CadScriptError(`Part Studio "${op.name}" is modified multiple times in the same script.`);
      }
      touchedTargets.add(existing.id);
      working[idx] = {
        id: existing.id,
        name: op.name,
        doc: createBlankStudioDoc(op.name, existing.doc),
        fn: op.fn,
        fresh: true,
      };
    } else {
      const freshDoc = createBlankStudioDoc(op.name);
      working.push({
        id: freshDoc.id,
        name: op.name,
        doc: freshDoc,
        fn: op.fn,
        fresh: true,
      });
    }
  }

  return working.map(item =>
    item.fn ? { mode: 'edit', name: item.name, base: item.doc, fn: item.fn } : { mode: 'keep', name: item.name, base: item.doc }
  );
}

/**
 * Evaluates a multi-studio `project(...)` script against an existing single-studio document or
 * `CamncProjectFileV1` envelope and inspects each Part Studio independently.
 */
export async function editCadProject(
  start: CadDocument | CamncProjectFileV1 | null,
  scriptInput: CadProjectScriptDescriptor | CadProjectScript,
  options: { name?: string; toolpaths?: boolean; bit?: number } = {}
): Promise<CadProjectEditResult> {
  const baseProject: CamncProjectFileV1 = start
    ? parseCamncProjectFile(structuredClone(start))
    : parseCamncProjectFile(createBlankStudioDoc(options.name ?? 'Untitled project'));

  const descriptor: CadProjectScriptDescriptor = typeof scriptInput === 'function' ? project(scriptInput) : scriptInput;
  if (!isCadProjectScript(descriptor)) {
    return emptyInvalidProjectResult(baseProject, 'Export default project(name, p => { ... }).');
  }

  await initializeCadSolver();

  let explicitProjectName: string | undefined;
  const ops: PlannedOp[] = [];
  const builder: ProjectEdit = {
    name(title: string) {
      if (typeof title !== 'string' || !title.trim()) {
        throw new CadScriptError('p.name(title) requires a non-empty string.');
      }
      explicitProjectName = title.trim();
    },
    studio(name: string, fn: CadScript) {
      if (typeof name !== 'string' || !name.trim()) {
        throw new CadScriptError('p.studio(name, d => { ... }) requires a non-empty studio name.');
      }
      if (typeof fn !== 'function') {
        throw new CadScriptError(`p.studio("${name}", ...) requires a function callback.`);
      }
      ops.push({ kind: 'studio', name: name.trim(), fn });
    },
    existingStudio(nameOrId: string, fn: CadScript) {
      if (typeof nameOrId !== 'string' || !nameOrId.trim()) {
        throw new CadScriptError('p.existingStudio(nameOrId, d => { ... }) requires a studio name or ID.');
      }
      if (typeof fn !== 'function') {
        throw new CadScriptError(`p.existingStudio("${nameOrId}", ...) requires a function callback.`);
      }
      ops.push({ kind: 'existingStudio', target: nameOrId.trim(), fn });
    },
    removeStudio(nameOrId: string) {
      if (typeof nameOrId !== 'string' || !nameOrId.trim()) {
        throw new CadScriptError('p.removeStudio(nameOrId) requires a studio name or ID.');
      }
      ops.push({ kind: 'removeStudio', target: nameOrId.trim() });
    },
  };

  let plans: ResolvedStudioPlan[];
  try {
    const returned = descriptor.run(builder) as unknown;
    if (returned && typeof returned === 'object' && 'then' in returned) {
      throw new CadScriptError('Project scripts must finish synchronously.');
    }
    plans = buildStudioPlans(baseProject, ops);
    if (plans.length === 0) {
      throw new CadScriptError('A project script must define at least one studio with p.studio(name, d => { ... }).');
    }
    if (plans.length > kMaxProjectStudios) {
      throw new CadScriptError(`A project can contain at most ${kMaxProjectStudios} Part Studios (got ${plans.length}).`);
    }
  } catch (error) {
    if (!(error instanceof CadScriptError)) throw error;
    return emptyInvalidProjectResult(baseProject, error.message);
  }

  const studioResults: CadProjectStudioEditResult[] = [];
  const nextDocs: CadDocument[] = [];
  const studioErrors: string[] = [];

  for (const plan of plans) {
    let result: CadEditResult;
    if (plan.mode === 'edit') {
      result = await editCad(plan.base, plan.fn, {
        name: plan.name,
        toolpaths: options.toolpaths,
        ...(options.bit !== undefined && { bit: options.bit }),
      });
    } else {
      const inspected = await inspectCadDocument(plan.base, new Map(), {
        toolpaths: options.toolpaths,
        ...(options.bit !== undefined && { bit: options.bit }),
      });
      result = { ...inspected, ok: inspected.report.ok };
    }
    const finalDoc: CadDocument = {
      ...result.document,
      name: plan.name,
    };
    const finalResult: CadEditResult = { ...result, document: finalDoc };
    studioResults.push({
      id: finalDoc.id,
      name: plan.name,
      result: finalResult,
    });
    nextDocs.push(finalDoc);
    if (finalResult.scriptError) {
      studioErrors.push(`${plan.name}: ${finalResult.scriptError}`);
    }
  }

  if (studioErrors.length > 0) {
    return {
      ok: false,
      project: baseProject,
      studios: studioResults,
      scriptError: studioErrors.join('\n'),
    };
  }

  const resolvedProjectName =
    explicitProjectName || descriptor.name?.trim() || options.name?.trim() || baseProject.name || nextDocs[0]!.name || 'Untitled project';
  const activeStudioId = nextDocs.some(doc => doc.id === baseProject.activeStudioId) ? baseProject.activeStudioId : nextDocs[0]!.id;

  const projectDoc: CamncProjectFileV1 = {
    version: 1,
    kind: 'camnc-project',
    name: resolvedProjectName,
    studios: nextDocs,
    activeStudioId,
  };

  const ok = studioResults.every(studio => studio.result.ok);
  return {
    ok,
    project: projectDoc,
    studios: studioResults,
  };
}

/**
 * Re-inspects an existing single-studio document or `CamncProjectFileV1` envelope on the host side
 * outside any untrusted isolate.
 */
export async function inspectCadProject(
  projectInput: CadDocument | CamncProjectFileV1,
  options: { toolpaths?: boolean; bit?: number; signal?: AbortSignal } = {}
): Promise<CadProjectEditResult> {
  const parsed = parseCamncProjectFile(structuredClone(projectInput));
  if (parsed.studios.length > kMaxProjectStudios) {
    throw new CadScriptError(`A project can contain at most ${kMaxProjectStudios} Part Studios (got ${parsed.studios.length}).`);
  }
  await initializeCadSolver();

  const studioResults: CadProjectStudioEditResult[] = [];
  const docs: CadDocument[] = [];
  for (const studio of parsed.studios) {
    const inspected = await inspectCadDocument(studio, new Map(), options);
    const result: CadEditResult = { ...inspected, ok: inspected.report.ok };
    studioResults.push({ id: studio.id, name: studio.name, result });
    docs.push(inspected.document);
  }

  return {
    ok: studioResults.every(studio => studio.result.ok),
    project: {
      version: 1,
      kind: 'camnc-project',
      name: parsed.name,
      studios: docs,
      activeStudioId: docs.some(doc => doc.id === parsed.activeStudioId) ? parsed.activeStudioId : docs[0]!.id,
    },
    studios: studioResults,
  };
}
