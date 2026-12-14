import type { CadDocument, EvaluatedCadPart } from '@wbcnc/cad';
import type { AssistantRecipeName, AssistantRecipeParameters, AssistantRequirements } from '@wbcnc/cad-assistant-core';
import type { CadReport, CadReportIssue, compactCadReport } from '@wbcnc/cad-script';

export type StoredDesignReport = CadReport | ReturnType<typeof compactCadReport>;

export const AGENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface StoredScriptRecord {
  scriptId: string;
  hash: string;
  source: string;
  baseId: string;
  baseRevision: number;
  recipe?: AssistantRecipeName;
  parameters?: AssistantRecipeParameters;
}

export interface StoredSessionState {
  scripts: StoredScriptRecord[];
  requirements?: AssistantRequirements;
  requests?: string[];
  lastBit?: number;
  consecutiveStabilityFailures?: number;
}

export interface StoredCandidate {
  scriptId: string;
  hash: string;
  source: string;
  document: CadDocument;
  parts: EvaluatedCadPart[];
  report: CadReport;
  bit?: number;
}

export interface AgentSessionRow {
  id: string;
  userId: string;
  targetDocId: string | null;
  baseRevision: number;
  baseDoc: CadDocument;
  state: StoredSessionState;
  latestScriptId: string | null;
  latestCandidate: StoredCandidate | null;
  latestReport: StoredDesignReport | null;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface AgentDraftRecord {
  id: string;
  userId: string;
  sessionId: string;
  mode: 'new' | 'proposal';
  targetDocId: string | null;
  baseRevision: number | null;
  revisionSeq: number;
  title: string;
  summary: string;
  documentJson: string;
  scriptSource: string;
  warnings: Array<CadReportIssue | { code?: string; message: string }>;
  status: 'pending' | 'opened' | 'applied' | 'dismissed';
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

function expiresAtIso(nowMs: number): string {
  return new Date(nowMs + AGENT_TTL_MS).toISOString();
}

function parseSessionState(raw: string): StoredSessionState {
  const parsed = JSON.parse(raw) as Partial<StoredSessionState> | StoredScriptRecord[];
  if (Array.isArray(parsed)) return { scripts: parsed };
  return {
    scripts: Array.isArray(parsed?.scripts) ? parsed.scripts : [],
    ...(parsed?.requirements && { requirements: parsed.requirements }),
    ...(Array.isArray(parsed?.requests) && { requests: parsed.requests }),
    ...(typeof parsed?.lastBit === 'number' && { lastBit: parsed.lastBit }),
    ...(typeof parsed?.consecutiveStabilityFailures === 'number' && {
      consecutiveStabilityFailures: parsed.consecutiveStabilityFailures,
    }),
  };
}

export async function createAgentSession(
  db: D1Database,
  params: {
    userId: string;
    baseDoc: CadDocument;
    targetDocId: string | null;
    latestReport?: StoredDesignReport | null;
  }
): Promise<AgentSessionRow> {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const expiresAt = expiresAtIso(nowMs);
  const id = crypto.randomUUID();
  const state: StoredSessionState = { scripts: [] };

  await db
    .prepare(
      `INSERT INTO agent_sessions (
        id, user_id, target_doc_id, base_revision, base_doc_json, scripts_json,
        latest_script_id, latest_candidate_json, latest_report_json, created_at, updated_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?)`
    )
    .bind(
      id,
      params.userId,
      params.targetDocId,
      params.baseDoc.revision,
      JSON.stringify(params.baseDoc),
      JSON.stringify(state),
      params.latestReport ? JSON.stringify(params.latestReport) : null,
      now,
      now,
      expiresAt
    )
    .run();

  return {
    id,
    userId: params.userId,
    targetDocId: params.targetDocId,
    baseRevision: params.baseDoc.revision,
    baseDoc: params.baseDoc,
    state,
    latestScriptId: null,
    latestCandidate: null,
    latestReport: params.latestReport ?? null,
    createdAt: now,
    updatedAt: now,
    expiresAt,
  };
}

export async function getAgentSession(db: D1Database, sessionId: string, userId: string): Promise<AgentSessionRow | null> {
  const now = new Date().toISOString();
  const row = await db
    .prepare(
      `SELECT id, user_id, target_doc_id, base_revision, base_doc_json, scripts_json,
              latest_script_id, latest_candidate_json, latest_report_json, created_at, updated_at, expires_at
       FROM agent_sessions
       WHERE id = ? AND user_id = ? AND expires_at > ?`
    )
    .bind(sessionId, userId, now)
    .first<{
      id: string;
      user_id: string;
      target_doc_id: string | null;
      base_revision: number;
      base_doc_json: string;
      scripts_json: string;
      latest_script_id: string | null;
      latest_candidate_json: string | null;
      latest_report_json: string | null;
      created_at: string;
      updated_at: string;
      expires_at: string;
    }>();

  if (!row) return null;
  return {
    id: row.id,
    userId: row.user_id,
    targetDocId: row.target_doc_id,
    baseRevision: row.base_revision,
    baseDoc: JSON.parse(row.base_doc_json) as CadDocument,
    state: parseSessionState(row.scripts_json),
    latestScriptId: row.latest_script_id,
    latestCandidate: row.latest_candidate_json ? (JSON.parse(row.latest_candidate_json) as StoredCandidate) : null,
    latestReport: row.latest_report_json ? (JSON.parse(row.latest_report_json) as StoredDesignReport) : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
  };
}

export async function updateAgentSession(
  db: D1Database,
  params: {
    sessionId: string;
    userId: string;
    state: StoredSessionState;
    latestScriptId: string | null;
    latestCandidate: StoredCandidate | null;
    latestReport: StoredDesignReport | null;
  }
): Promise<void> {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const expiresAt = expiresAtIso(nowMs);
  await db
    .prepare(
      `UPDATE agent_sessions
       SET scripts_json = ?,
           latest_script_id = ?,
           latest_candidate_json = ?,
           latest_report_json = ?,
           updated_at = ?,
           expires_at = ?
       WHERE id = ? AND user_id = ?`
    )
    .bind(
      JSON.stringify(params.state),
      params.latestScriptId,
      params.latestCandidate ? JSON.stringify(params.latestCandidate) : null,
      params.latestReport ? JSON.stringify(params.latestReport) : null,
      now,
      expiresAt,
      params.sessionId,
      params.userId
    )
    .run();
}

export async function getLatestAgentDraftDocument(db: D1Database, sessionId: string, userId: string): Promise<CadDocument | null> {
  const now = new Date().toISOString();
  const row = await db
    .prepare(
      `SELECT document_json
       FROM agent_drafts
       WHERE session_id = ? AND user_id = ? AND expires_at > ?
       ORDER BY revision_seq DESC, updated_at DESC
       LIMIT 1`
    )
    .bind(sessionId, userId, now)
    .first<{ document_json: string }>();
  if (!row) return null;
  try {
    return JSON.parse(row.document_json) as CadDocument;
  } catch {
    return null;
  }
}

interface AgentDraftDbRow {
  id: string;
  user_id: string;
  session_id: string;
  mode: 'new' | 'proposal';
  target_doc_id: string | null;
  base_revision: number | null;
  revision_seq: number;
  title: string;
  summary: string;
  document_json: string;
  script_source: string;
  warnings_json: string | null;
  status: 'pending' | 'opened' | 'applied' | 'dismissed';
  created_at: string;
  updated_at: string;
  expires_at: string;
}

function rowToDraftRecord(row: AgentDraftDbRow): AgentDraftRecord {
  let warnings: Array<CadReportIssue | { code?: string; message: string }> = [];
  if (row.warnings_json) {
    try {
      const parsed = JSON.parse(row.warnings_json);
      if (Array.isArray(parsed)) warnings = parsed as Array<CadReportIssue | { code?: string; message: string }>;
    } catch {
      warnings = [];
    }
  }
  return {
    id: row.id,
    userId: row.user_id,
    sessionId: row.session_id,
    mode: row.mode,
    targetDocId: row.target_doc_id,
    baseRevision: row.base_revision,
    revisionSeq: row.revision_seq,
    title: row.title,
    summary: row.summary,
    documentJson: row.document_json,
    scriptSource: row.script_source,
    warnings,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
  };
}

export async function getAgentDraftById(db: D1Database, draftId: string, userId: string): Promise<AgentDraftRecord | null> {
  const now = new Date().toISOString();
  const row = await db
    .prepare(
      `SELECT id, user_id, session_id, mode, target_doc_id, base_revision, revision_seq,
              title, summary, document_json, script_source, warnings_json, status,
              created_at, updated_at, expires_at
       FROM agent_drafts
       WHERE id = ? AND user_id = ? AND expires_at > ?`
    )
    .bind(draftId, userId, now)
    .first<AgentDraftDbRow>();
  return row ? rowToDraftRecord(row) : null;
}

export async function getLatestAgentDraftForUser(db: D1Database, userId: string): Promise<AgentDraftRecord | null> {
  const now = new Date().toISOString();
  const row = await db
    .prepare(
      `SELECT id, user_id, session_id, mode, target_doc_id, base_revision, revision_seq,
              title, summary, document_json, script_source, warnings_json, status,
              created_at, updated_at, expires_at
       FROM agent_drafts
       WHERE user_id = ? AND expires_at > ?
       ORDER BY updated_at DESC
       LIMIT 1`
    )
    .bind(userId, now)
    .first<AgentDraftDbRow>();
  return row ? rowToDraftRecord(row) : null;
}

export async function upsertAgentDraft(
  db: D1Database,
  params: {
    userId: string;
    sessionId: string;
    mode: 'new' | 'proposal';
    targetDocId: string | null;
    baseRevision: number | null;
    title: string;
    summary: string;
    document: CadDocument;
    scriptSource: string;
    warnings: Array<CadReportIssue | { code?: string; message: string }>;
    /** True when the session was created in this same request, so no prior draft can exist yet. */
    skipExistingCheck?: boolean;
  }
): Promise<AgentDraftRecord> {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const expiresAt = expiresAtIso(nowMs);
  const documentJson = JSON.stringify(params.document);
  const warningsJson = JSON.stringify(params.warnings);

  const existing = params.skipExistingCheck
    ? null
    : await db
        .prepare(
          `SELECT id, revision_seq, created_at
           FROM agent_drafts
           WHERE session_id = ? AND user_id = ? AND expires_at > ?
           ORDER BY updated_at DESC
           LIMIT 1`
        )
        .bind(params.sessionId, params.userId, now)
        .first<{ id: string; revision_seq: number; created_at: string }>();

  if (existing) {
    const revisionSeq = existing.revision_seq + 1;
    await db
      .prepare(
        `UPDATE agent_drafts
         SET mode = ?,
             target_doc_id = ?,
             base_revision = ?,
             revision_seq = ?,
             title = ?,
             summary = ?,
             document_json = ?,
             script_source = ?,
             warnings_json = ?,
             status = 'pending',
             updated_at = ?,
             expires_at = ?
         WHERE id = ? AND user_id = ?`
      )
      .bind(
        params.mode,
        params.targetDocId,
        params.baseRevision,
        revisionSeq,
        params.title,
        params.summary,
        documentJson,
        params.scriptSource,
        warningsJson,
        now,
        expiresAt,
        existing.id,
        params.userId
      )
      .run();

    return {
      id: existing.id,
      userId: params.userId,
      sessionId: params.sessionId,
      mode: params.mode,
      targetDocId: params.targetDocId,
      baseRevision: params.baseRevision,
      revisionSeq,
      title: params.title,
      summary: params.summary,
      documentJson,
      scriptSource: params.scriptSource,
      warnings: params.warnings,
      status: 'pending',
      createdAt: existing.created_at,
      updatedAt: now,
      expiresAt,
    };
  }

  const id = crypto.randomUUID();
  await db
    .prepare(
      `INSERT INTO agent_drafts (
        id, user_id, session_id, mode, target_doc_id, base_revision, revision_seq,
        title, summary, document_json, script_source, warnings_json, status,
        created_at, updated_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`
    )
    .bind(
      id,
      params.userId,
      params.sessionId,
      params.mode,
      params.targetDocId,
      params.baseRevision,
      params.title,
      params.summary,
      documentJson,
      params.scriptSource,
      warningsJson,
      now,
      now,
      expiresAt
    )
    .run();

  return {
    id,
    userId: params.userId,
    sessionId: params.sessionId,
    mode: params.mode,
    targetDocId: params.targetDocId,
    baseRevision: params.baseRevision,
    revisionSeq: 1,
    title: params.title,
    summary: params.summary,
    documentJson,
    scriptSource: params.scriptSource,
    warnings: params.warnings,
    status: 'pending',
    createdAt: now,
    updatedAt: now,
    expiresAt,
  };
}
