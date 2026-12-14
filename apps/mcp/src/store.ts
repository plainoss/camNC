import { isCamncProjectFile, parseCamncProjectFile, type CadDocument, type CamncProjectFileV1, type EvaluatedCadPart } from '@wbcnc/cad';
import type { AssistantRecipeName, AssistantRecipeParameters, AssistantRequirements } from '@wbcnc/cad-assistant-core';
import type { CadReport, CadReportIssue, compactCadReport } from '@wbcnc/cad-script';

export interface StoredProjectReport {
  kind: 'project-report';
  name: string;
  activeStudioId: string;
  studios: Array<{
    id: string;
    name: string;
    report: CadReport | ReturnType<typeof compactCadReport>;
  }>;
}

export type StoredDesignReport = CadReport | ReturnType<typeof compactCadReport> | StoredProjectReport;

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

export interface StoredStudioCandidate {
  id: string;
  name: string;
  document: CadDocument;
  parts: EvaluatedCadPart[];
  report: CadReport;
}

export interface StoredCandidate {
  scriptId: string;
  hash: string;
  source: string;
  document: CadDocument;
  parts: EvaluatedCadPart[];
  report: CadReport;
  bit?: number;
  project?: CamncProjectFileV1;
  studios?: StoredStudioCandidate[];
}

export interface AgentSessionRow {
  id: string;
  userId: string;
  targetDocId: string | null;
  baseRevision: number;
  baseDoc: CadDocument;
  baseProject?: CamncProjectFileV1;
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

export function createInMemoryAgentSession(params: {
  userId: string;
  baseDoc: CadDocument;
  baseProject?: CamncProjectFileV1;
  targetDocId: string | null;
  latestReport?: StoredDesignReport | null;
}): AgentSessionRow {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const expiresAt = expiresAtIso(nowMs);
  return {
    id: crypto.randomUUID(),
    userId: params.userId,
    targetDocId: params.targetDocId,
    baseRevision: params.baseDoc.revision,
    baseDoc: params.baseDoc,
    ...(params.baseProject && { baseProject: params.baseProject }),
    state: { scripts: [] },
    latestScriptId: null,
    latestCandidate: null,
    latestReport: params.latestReport ?? null,
    createdAt: now,
    updatedAt: now,
    expiresAt,
  };
}

export async function createAgentSession(
  db: D1Database,
  params: {
    userId: string;
    baseDoc: CadDocument;
    baseProject?: CamncProjectFileV1;
    targetDocId: string | null;
    latestReport?: StoredDesignReport | null;
  }
): Promise<AgentSessionRow> {
  const session = createInMemoryAgentSession(params);
  await buildSaveAgentSessionStatement(db, {
    session,
    userId: params.userId,
    state: session.state,
    latestScriptId: null,
    latestCandidate: null,
    latestReport: session.latestReport,
    isNewSession: true,
  }).run();
  return session;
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
  const parsedBaseRaw = JSON.parse(row.base_doc_json) as unknown;
  let baseDoc: CadDocument;
  let baseProject: CamncProjectFileV1 | undefined;
  if (isCamncProjectFile(parsedBaseRaw)) {
    const project = parseCamncProjectFile(parsedBaseRaw);
    baseProject = project;
    baseDoc = project.studios.find(s => s.id === project.activeStudioId) ?? project.studios[0]!;
  } else {
    baseDoc = parsedBaseRaw as CadDocument;
  }
  return {
    id: row.id,
    userId: row.user_id,
    targetDocId: row.target_doc_id,
    baseRevision: row.base_revision,
    baseDoc,
    ...(baseProject && { baseProject }),
    state: parseSessionState(row.scripts_json),
    latestScriptId: row.latest_script_id,
    latestCandidate: row.latest_candidate_json ? (JSON.parse(row.latest_candidate_json) as StoredCandidate) : null,
    latestReport: row.latest_report_json ? (JSON.parse(row.latest_report_json) as StoredDesignReport) : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
  };
}

export interface SaveAgentSessionParams {
  session: AgentSessionRow;
  userId: string;
  state: StoredSessionState;
  latestScriptId: string | null;
  latestCandidate: StoredCandidate | null;
  latestReport: StoredDesignReport | null;
  /** True when the session row has not been inserted into D1 yet. */
  isNewSession?: boolean;
}

function buildSaveAgentSessionStatement(db: D1Database, params: SaveAgentSessionParams): D1PreparedStatement {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const expiresAt = expiresAtIso(nowMs);
  const stateJson = JSON.stringify(params.state);
  const candidateJson = params.latestCandidate ? JSON.stringify(params.latestCandidate) : null;
  const reportJson = params.latestReport ? JSON.stringify(params.latestReport) : null;

  if (params.isNewSession) {
    return db
      .prepare(
        `INSERT INTO agent_sessions (
          id, user_id, target_doc_id, base_revision, base_doc_json, scripts_json,
          latest_script_id, latest_candidate_json, latest_report_json, created_at, updated_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        params.session.id,
        params.userId,
        params.session.targetDocId,
        params.session.baseRevision,
        JSON.stringify(params.session.baseProject ?? params.session.baseDoc),
        stateJson,
        params.latestScriptId,
        candidateJson,
        reportJson,
        params.session.createdAt,
        now,
        expiresAt
      );
  }

  return db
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
    .bind(stateJson, params.latestScriptId, candidateJson, reportJson, now, expiresAt, params.session.id, params.userId);
}

export async function saveAgentSession(db: D1Database, params: SaveAgentSessionParams): Promise<void> {
  await buildSaveAgentSessionStatement(db, params).run();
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

export interface ExistingAgentDraftMeta {
  id: string;
  revisionSeq: number;
  createdAt: string;
  document?: CadDocument | CamncProjectFileV1 | null;
}

export async function getLatestAgentDraftMeta(
  db: D1Database,
  sessionId: string,
  userId: string,
  options: { includeDocument?: boolean } = {}
): Promise<ExistingAgentDraftMeta | null> {
  const now = new Date().toISOString();
  const columns = options.includeDocument ? 'id, revision_seq, created_at, document_json' : 'id, revision_seq, created_at';
  const row = await db
    .prepare(
      `SELECT ${columns}
       FROM agent_drafts
       WHERE session_id = ? AND user_id = ? AND expires_at > ?
       ORDER BY revision_seq DESC, updated_at DESC
       LIMIT 1`
    )
    .bind(sessionId, userId, now)
    .first<{ id: string; revision_seq: number; created_at: string; document_json?: string }>();
  if (!row) return null;
  let document: CadDocument | CamncProjectFileV1 | null | undefined;
  if (options.includeDocument) {
    try {
      document = row.document_json ? (JSON.parse(row.document_json) as CadDocument | CamncProjectFileV1) : null;
    } catch {
      document = null;
    }
  }
  return {
    id: row.id,
    revisionSeq: row.revision_seq,
    createdAt: row.created_at,
    ...(options.includeDocument && { document }),
  };
}

export async function getLatestAgentDraftDocument(
  db: D1Database,
  sessionId: string,
  userId: string
): Promise<CadDocument | CamncProjectFileV1 | null> {
  const meta = await getLatestAgentDraftMeta(db, sessionId, userId, { includeDocument: true });
  return meta?.document ?? null;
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

export interface UpsertAgentDraftParams {
  userId: string;
  sessionId: string;
  mode: 'new' | 'proposal';
  targetDocId: string | null;
  baseRevision: number | null;
  title: string;
  summary: string;
  document: CadDocument | CamncProjectFileV1;
  scriptSource: string;
  warnings: Array<CadReportIssue | { code?: string; message: string }>;
  /** Pre-fetched existing draft metadata (null means known absent; undefined queries D1). */
  existingDraft?: ExistingAgentDraftMeta | null;
}

function buildUpsertAgentDraftStatement(
  db: D1Database,
  params: Omit<UpsertAgentDraftParams, 'existingDraft'>,
  existing: ExistingAgentDraftMeta | null
): { stmt: D1PreparedStatement; record: AgentDraftRecord } {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const expiresAt = expiresAtIso(nowMs);
  const documentJson = JSON.stringify(params.document);
  const warningsJson = JSON.stringify(params.warnings);

  if (existing) {
    const revisionSeq = existing.revisionSeq + 1;
    const stmt = db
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
      );

    return {
      stmt,
      record: {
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
        createdAt: existing.createdAt,
        updatedAt: now,
        expiresAt,
      },
    };
  }

  const id = crypto.randomUUID();
  const stmt = db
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
    );

  return {
    stmt,
    record: {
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
    },
  };
}

export async function upsertAgentDraft(db: D1Database, params: UpsertAgentDraftParams): Promise<AgentDraftRecord> {
  const existing =
    params.existingDraft !== undefined
      ? params.existingDraft
      : await getLatestAgentDraftMeta(db, params.sessionId, params.userId, { includeDocument: false });
  const { stmt, record } = buildUpsertAgentDraftStatement(db, params, existing);
  await stmt.run();
  return record;
}

/** Atomically persists both session state and draft revision in a single D1 batch transaction. */
export async function saveSessionAndDraft(
  db: D1Database,
  params: {
    session: SaveAgentSessionParams;
    draft: UpsertAgentDraftParams;
  }
): Promise<AgentDraftRecord> {
  const existing =
    params.draft.existingDraft !== undefined
      ? params.draft.existingDraft
      : await getLatestAgentDraftMeta(db, params.draft.sessionId, params.draft.userId, { includeDocument: false });
  const sessionStmt = buildSaveAgentSessionStatement(db, params.session);
  const { stmt: draftStmt, record } = buildUpsertAgentDraftStatement(db, params.draft, existing);
  await db.batch([sessionStmt, draftStmt]);
  return record;
}
