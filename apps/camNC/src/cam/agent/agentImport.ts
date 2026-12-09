import { parseCadDocument, type CadDocument } from '@wbcnc/cad';
import { inspectCadDocument, type CadInspection } from '@wbcnc/cad-script';
import { importDesignJob, listJobs, saveJob, type CamJobV1 } from '../jobDb';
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

/** Validates an untrusted agent draft document with the app's trusted CAD parser and solver. */
export async function validateAgentDraftDocument(rawDocument: unknown): Promise<CadInspection> {
  const parsed = parseCadDocument(structuredClone(rawDocument));
  const inspected = await inspectCadDocument(parsed);
  if (!inspected.report.ok || inspected.report.errors.length > 0) {
    const reason = inspected.report.errors.map(error => error.message).join('\n');
    throw new Error(reason || 'This chat draft failed local geometry validation.');
  }
  return inspected;
}

/**
 * Imports a chat draft into IndexedDB, updating an existing job for the same `origin.sessionId` if present,
 * and marks the backend draft as `opened`.
 */
export async function importAgentDraftJob(
  draft: AgentDraftDetail,
  options: { client?: AgentApiClient; markOpened?: boolean } = {}
): Promise<ImportedAgentDraft> {
  const inspected = await validateAgentDraftDocument(draft.document);
  const title = resolveAgentDraftTitle(inspected.document.name, draft.title);
  const existing = (await listJobs()).find(job => job.origin?.kind === 'agent' && job.origin.sessionId === draft.sessionId);

  let job: CamJobV1;
  if (existing) {
    const nextDocument: CadDocument = {
      ...structuredClone(inspected.document),
      id: existing.design?.draft.id ?? inspected.document.id,
      name: title,
    };
    job = await saveJob({
      ...existing,
      name: title,
      fileName: title,
      origin: { kind: 'agent', sessionId: draft.sessionId, draftId: draft.id },
      design: {
        acceptedRevision: existing.design?.acceptedRevision ?? 0,
        partGeometryKeys: existing.design?.partGeometryKeys ?? {},
        ...(existing.design?.accepted && { accepted: existing.design.accepted }),
        ...(existing.design?.holeChoiceIssues && { holeChoiceIssues: existing.design.holeChoiceIssues }),
        draft: nextDocument,
      },
    });
  } else {
    job = await importDesignJob({ ...structuredClone(inspected.document), name: title }, title, {
      kind: 'agent',
      sessionId: draft.sessionId,
      draftId: draft.id,
    });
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
