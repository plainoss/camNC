import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const users = sqliteTable('users', {
  id: text().primaryKey(),
  // superjson-serialized zustand persist value ({ json, meta }).
  settings: text({ mode: 'json' }).$type<unknown>().notNull(),
  name: text().notNull(),
  email: text().notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const agentSessions = sqliteTable(
  'agent_sessions',
  {
    id: text().primaryKey().notNull(),
    userId: text('user_id').notNull(),
    targetDocId: text('target_doc_id'),
    baseRevision: integer('base_revision').notNull().default(0),
    baseDocJson: text('base_doc_json').notNull(),
    scriptsJson: text('scripts_json').notNull(),
    latestScriptId: text('latest_script_id'),
    latestCandidateJson: text('latest_candidate_json'),
    latestReportJson: text('latest_report_json'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    expiresAt: text('expires_at').notNull(),
  },
  table => [
    index('agent_sessions_user_updated_idx').on(table.userId, table.updatedAt),
    index('agent_sessions_expires_at_idx').on(table.expiresAt),
  ]
);

export const agentDrafts = sqliteTable(
  'agent_drafts',
  {
    id: text().primaryKey().notNull(),
    userId: text('user_id').notNull(),
    sessionId: text('session_id').notNull(),
    mode: text().notNull(),
    targetDocId: text('target_doc_id'),
    baseRevision: integer('base_revision'),
    revisionSeq: integer('revision_seq').notNull().default(1),
    title: text().notNull(),
    summary: text().notNull(),
    documentJson: text('document_json').notNull(),
    scriptSource: text('script_source').notNull(),
    warningsJson: text('warnings_json').notNull(),
    status: text().notNull().default('pending'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    expiresAt: text('expires_at').notNull(),
  },
  table => [
    index('agent_drafts_user_status_updated_idx').on(table.userId, table.status, table.updatedAt),
    index('agent_drafts_expires_at_idx').on(table.expiresAt),
  ]
);
