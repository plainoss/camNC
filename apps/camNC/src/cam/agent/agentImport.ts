import { parseCamncProjectFile, type CadDocument, type CamncProjectFileV1 } from '@wbcnc/cad';
import { inspectCadDocument, type CadInspection } from '@wbcnc/cad-script';
import { getJob, importDesignJob, importProjectJob, listJobs, saveJob, type CamJobV1, type PartStudioV1 } from '../jobDb';
import { agentApiClient, type AgentApiClient, type AgentDraftDetail } from './agentApiClient';

export interface ImportedAgentDraft {
  job: CamJobV1;
  inspected: CadInspection;
  created: boolean;
}

const kUntitledNames = new Set(['untitled', 'untitled design']);

/** Resolves the display title for a chat draft, preferring `draft.title` when `document.name` is missing or untitled. */
export function resolveAgentDraftTitle(documentName: string | undefined, draftTitle: string | undefined): string {
  const docName = documentName?.trim() ?? '';
  const fallbackTitle = draftTitle?.trim() ?? '';
  const isUntitled = !docName || kUntitledNames.has(docName.toLowerCase());
  if (isUntitled && fallbackTitle) return fallbackTitle;
  return docName || fallbackTitle || 'Chat design';
}

/** Validates an untrusted agent draft document or multi-studio project envelope with the app's trusted CAD parser and solver. */
export async function validateAgentDraftProject(
  rawDocument: unknown
): Promise<{ project: CamncProjectFileV1; inspections: CadInspection[] }> {
  const project = parseCamncProjectFile(structuredClone(rawDocument));
  const inspections = await Promise.all(project.studios.map(studio => inspectCadDocument(studio)));
  const errors: string[] = [];
  for (let i = 0; i < inspections.length; i++) {
    const inspected = inspections[i]!;
    if (!inspected.report.ok || inspected.report.errors.length > 0) {
      const studioName = project.studios[i]!.name || `Part Studio ${i + 1}`;
      for (const err of inspected.report.errors) {
        errors.push(project.studios.length > 1 ? `${studioName}: ${err.message}` : err.message);
      }
    }
  }
  if (errors.length > 0) {
    throw new Error(errors.join('\n') || 'This chat draft failed local geometry validation.');
  }
  return { project, inspections };
}

/** Validates an untrusted agent draft document with the app's trusted CAD parser and solver. */
export async function validateAgentDraftDocument(rawDocument: unknown): Promise<CadInspection> {
  const { inspections } = await validateAgentDraftProject(rawDocument);
  return inspections[0]!;
}

/**
 * Imports a chat draft into IndexedDB, updating an existing job for the same `origin.sessionId` if present,
 * and marks the backend draft as `opened`.
 */
export async function importAgentDraftJob(
  draft: AgentDraftDetail,
  options: { client?: AgentApiClient; markOpened?: boolean; targetJobId?: string } = {}
): Promise<ImportedAgentDraft> {
  const { project, inspections } = await validateAgentDraftProject(draft.document);
  const inspected = inspections[0]!;
  const isSingle = project.studios.length === 1;
  const title = resolveAgentDraftTitle(isSingle ? inspected.document.name : project.name, draft.title);
  const existing = options.targetJobId
    ? await getJob(options.targetJobId)
    : (await listJobs()).find(job => job.origin?.kind === 'agent' && job.origin.sessionId === draft.sessionId);
  const origin = { kind: 'agent', sessionId: draft.sessionId, draftId: draft.id } as const;

  let job: CamJobV1;
  if (existing) {
    const existingStudios = existing.design?.studios ?? [];
    if (isSingle && existingStudios.length <= 1) {
      const prev = existingStudios[0];
      const nextDocument: CadDocument = {
        ...structuredClone(inspected.document),
        id: prev?.id ?? inspected.document.id,
        name: title,
      };
      const nextStudio: PartStudioV1 = {
        id: nextDocument.id,
        name: title,
        draft: nextDocument,
        acceptedRevision: prev?.acceptedRevision ?? existing.design?.acceptedRevision ?? 0,
        ...(prev?.accepted && { accepted: prev.accepted }),
      };
      job = await saveJob({
        ...existing,
        name: title,
        fileName: title,
        origin,
        design: {
          studios: [nextStudio],
          activeStudioId: nextStudio.id,
          acceptedRevision: existing.design?.acceptedRevision ?? 0,
          partGeometryKeys: existing.design?.partGeometryKeys ?? {},
          ...(existing.design?.holeChoiceIssues && { holeChoiceIssues: existing.design.holeChoiceIssues }),
        },
      });
    } else {
      const prevById = new Map(existingStudios.map(s => [s.id, s]));
      const studios: PartStudioV1[] = project.studios.map((studio, i) => {
        const cloned = structuredClone(studio);
        const studioName = cloned.name.trim() || `Part Studio ${i + 1}`;
        cloned.name = studioName;
        const prev = prevById.get(cloned.id);
        return {
          id: cloned.id,
          name: studioName,
          draft: cloned,
          acceptedRevision: prev?.acceptedRevision ?? 0,
          ...(prev?.accepted && { accepted: prev.accepted }),
        };
      });
      const activeStudioId = studios.some(s => s.id === project.activeStudioId) ? project.activeStudioId! : studios[0]!.id;
      job = await saveJob({
        ...existing,
        name: title,
        fileName: title,
        origin,
        design: {
          studios,
          activeStudioId,
          acceptedRevision: existing.design?.acceptedRevision ?? 0,
          partGeometryKeys: existing.design?.partGeometryKeys ?? {},
          ...(existing.design?.holeChoiceIssues && { holeChoiceIssues: existing.design.holeChoiceIssues }),
        },
      });
    }
  } else if (isSingle) {
    job = await importDesignJob({ ...structuredClone(inspected.document), name: title }, title, origin);
  } else {
    job = await importProjectJob({ ...project, name: title }, title, origin);
  }

  if (options.markOpened !== false) {
    const client = options.client ?? agentApiClient;
    await client.updateDraftStatus(draft.id, 'opened').catch(() => {});
  }

  return { job, inspected, created: !existing };
}

/** Fetches a draft by ID from `/api/agent/drafts/:id`, validates it locally, and imports it into IndexedDB. */
export async function importAgentDraftById(
  draftId: string,
  options: { client?: AgentApiClient; markOpened?: boolean } = {}
): Promise<ImportedAgentDraft> {
  const client = options.client ?? agentApiClient;
  const draft = await client.getDraft(draftId);
  return importAgentDraftJob(draft, { ...options, client });
}
