import { registerAppTool } from '@modelcontextprotocol/ext-apps/server';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { initializeCadSolver, parseCadDocument, type CadDocument } from '@wbcnc/cad';
import { buildAssemblyPreview, type SerializedAssemblyPreview } from '@wbcnc/cad-mesh';
import { z } from 'zod';
import type { Env } from './env';
import planegcsWasmModule from './generated/planegcs.wasm';
import { MCP_PREVIEW_RESOURCE_URI } from './previewWidget';
import { getAgentDraftById, getAgentSession, getLatestAgentDraftForUser } from './store';

/** Keep inline structuredContent well below host 1 MiB CallToolResult caps; larger meshes defer to read_design_preview. */
export const kMaxInlinePreviewChars = 250_000;

export const REMOTE_PREVIEW_TOOL_META = {
  ui: { resourceUri: MCP_PREVIEW_RESOURCE_URI },
} as const;

export const REMOTE_PREVIEW_PANE_META = {
  ui: { resourceUri: MCP_PREVIEW_RESOURCE_URI },
  'com.google.antigravity/ui': {
    entrypoints: [{ type: 'aux_pane', title: 'camNC 3D Preview' }],
  },
} as const;

/** Build serialized 3D preview meshes without ever failing a draft save if a part cannot be meshed in Workers. */
export async function tryBuildRemotePreview(document: CadDocument, title: string): Promise<SerializedAssemblyPreview | undefined> {
  try {
    await initializeCadSolver({ wasmModule: planegcsWasmModule });
    return buildAssemblyPreview(document, title);
  } catch {
    return undefined;
  }
}

/** Attach inline 3D preview meshes when compact, or mark as deferred so the iframe fetches via read_design_preview. */
export async function previewStructuredFields(
  document: CadDocument,
  title: string,
  maxInlineChars = kMaxInlinePreviewChars
): Promise<{ preview?: SerializedAssemblyPreview; previewDeferred?: true }> {
  const preview = await tryBuildRemotePreview(document, title);
  if (!preview) return {};
  if (JSON.stringify(preview).length <= maxInlineChars) {
    return { preview };
  }
  return { previewDeferred: true };
}

function resolveSessionTitle(document: CadDocument): string {
  const trimmed = document.name?.trim() ?? '';
  if (trimmed && !/^untitled(?:\s+design)?$/i.test(trimmed)) return trimmed;
  const namedPart = document.parts.find(part => part.name.trim() && !/^part\s+1$/i.test(part.name.trim()));
  return namedPart?.name.trim() || 'camNC Design';
}

async function resolvePreviewSource(
  env: Env,
  userId: string,
  args: { draftId?: string; sessionId?: string }
): Promise<
  | {
      ok: true;
      title: string;
      summary?: string;
      draftId?: string;
      sessionId?: string;
      mode?: 'new' | 'proposal';
      revisionSeq?: number;
      openUrl?: string;
      warnings?: Array<{ code?: string; message: string }>;
      document: CadDocument;
    }
  | { ok: false; error: string }
> {
  const baseUrl = env.CAMNC_APP_URL.replace(/\/+$/, '');
  if (args.draftId !== undefined) {
    const draft = await getAgentDraftById(env.DB, args.draftId, userId);
    if (!draft) return { ok: false, error: 'Unknown or expired draftId.' };
    return {
      ok: true,
      title: draft.title,
      summary: draft.summary,
      draftId: draft.id,
      sessionId: draft.sessionId,
      mode: draft.mode,
      revisionSeq: draft.revisionSeq,
      openUrl: `${baseUrl}/cam/open/${draft.id}`,
      warnings: draft.warnings,
      document: parseCadDocument(JSON.parse(draft.documentJson)),
    };
  }
  if (args.sessionId !== undefined) {
    const session = await getAgentSession(env.DB, args.sessionId, userId);
    if (!session) return { ok: false, error: 'Unknown or expired sessionId.' };
    if (!session.latestCandidate) return { ok: false, error: 'No passing candidate has been checked in this session yet.' };
    const document = parseCadDocument(session.latestCandidate.document);
    return {
      ok: true,
      title: resolveSessionTitle(document),
      sessionId: session.id,
      document,
    };
  }
  const latest = await getLatestAgentDraftForUser(env.DB, userId);
  if (!latest) return { ok: false, error: 'No finalized camNC design draft found yet. Finalize a design first.' };
  return {
    ok: true,
    title: latest.title,
    summary: latest.summary,
    draftId: latest.id,
    sessionId: latest.sessionId,
    mode: latest.mode,
    revisionSeq: latest.revisionSeq,
    openUrl: `${baseUrl}/cam/open/${latest.id}`,
    warnings: latest.warnings,
    document: parseCadDocument(JSON.parse(latest.documentJson)),
  };
}

/** Registers `preview_design` (re-open 3D preview) and app-only `read_design_preview` (deferred binary mesh fetch). */
export function registerRemotePreviewTools(server: McpServer, env: Env, userId: string): void {
  registerAppTool(
    server,
    'preview_design',
    {
      title: 'Preview 3D Design',
      description:
        'Re-open an interactive rotatable 3D preview of a finalized camNC draft or active session candidate (omit both IDs for the latest draft). Only call when re-opening a preview—check_design (when stage: "complete") and finalize_design already render the 3D widget. Do not search for or embed external reference/product images in your reply.',
      inputSchema: {
        draftId: z.string().min(1).optional().describe('Finalized draft ID from check_design or finalize_design.'),
        sessionId: z.string().min(1).optional().describe('Session ID from check_design when previewing before finalizing.'),
      },
      annotations: {
        title: 'Preview 3D design',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: REMOTE_PREVIEW_PANE_META,
    },
    async args => {
      try {
        const resolved = await resolvePreviewSource(env, userId, args);
        if (!resolved.ok) {
          return {
            content: [{ type: 'text' as const, text: resolved.error }],
            structuredContent: { ok: false, error: resolved.error },
            isError: true,
          };
        }
        const meta = {
          ok: true,
          title: resolved.title,
          ...(resolved.summary && { summary: resolved.summary }),
          ...(resolved.draftId && { draftId: resolved.draftId }),
          ...(resolved.sessionId && { sessionId: resolved.sessionId }),
          ...(resolved.mode && { mode: resolved.mode }),
          ...(resolved.revisionSeq !== undefined && { revisionSeq: resolved.revisionSeq }),
          ...(resolved.openUrl && { openUrl: resolved.openUrl }),
          ...(resolved.warnings && { warnings: resolved.warnings }),
          displayNote:
            'Interactive 3D preview widget rendered with exact CAD geometry; do not search for or embed external web or product images.',
        };
        const previewFields = await previewStructuredFields(resolved.document, resolved.title);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(meta) }],
          structuredContent: { ...meta, ...previewFields },
          isError: false,
        };
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : 'preview_design failed.';
        return {
          content: [{ type: 'text' as const, text: message }],
          structuredContent: { ok: false, error: message },
          isError: true,
        };
      }
    }
  );

  registerAppTool(
    server,
    'read_design_preview',
    {
      title: 'Read 3D Preview Meshes',
      description: 'App-only tool returning compact base64 triangle meshes for the interactive 3D preview widget.',
      inputSchema: {
        draftId: z.string().min(1).optional(),
        sessionId: z.string().min(1).optional(),
      },
      annotations: {
        title: 'Read 3D preview meshes',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    async args => {
      try {
        const resolved = await resolvePreviewSource(env, userId, args);
        if (!resolved.ok) {
          return {
            content: [{ type: 'text' as const, text: resolved.error }],
            structuredContent: { ok: false, error: resolved.error },
            isError: true,
          };
        }
        await initializeCadSolver({ wasmModule: planegcsWasmModule });
        const preview = buildAssemblyPreview(resolved.document, resolved.title);
        return {
          content: [{ type: 'text' as const, text: `Loaded 3D preview for ${resolved.title} (${preview.meshes.length} bodies).` }],
          structuredContent: {
            ok: true,
            title: resolved.title,
            ...(resolved.summary && { summary: resolved.summary }),
            ...(resolved.draftId && { draftId: resolved.draftId }),
            ...(resolved.sessionId && { sessionId: resolved.sessionId }),
            ...(resolved.mode && { mode: resolved.mode }),
            ...(resolved.revisionSeq !== undefined && { revisionSeq: resolved.revisionSeq }),
            ...(resolved.openUrl && { openUrl: resolved.openUrl }),
            ...(resolved.warnings && { warnings: resolved.warnings }),
            preview,
          },
          isError: false,
        };
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : 'Could not build 3D preview meshes.';
        return {
          content: [{ type: 'text' as const, text: message }],
          structuredContent: { ok: false, error: message },
          isError: true,
        };
      }
    }
  );
}
