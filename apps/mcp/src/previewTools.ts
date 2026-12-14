import { registerAppTool } from '@modelcontextprotocol/ext-apps/server';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { initializeCadSolver, parseCamncProjectFile, type CadDocument, type CamncProjectFileV1 } from '@wbcnc/cad';
import { buildAssemblyPreview } from '@wbcnc/cad-mesh';
import { deserializeAssemblyPreview, type DecodedAssemblyPreview, type SerializedAssemblyPreview } from '@wbcnc/cad-mesh/previewCodec';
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

export interface PreviewStudioSummary {
  id: string;
  name: string;
  partCount: number;
  overallSize?: [number, number, number];
}

function activePartCount(doc: CadDocument): number {
  const extruded = doc.parts.filter(part => part.extrude !== false).length;
  return extruded > 0 ? extruded : doc.parts.length;
}

function selectProjectStudio(project: CamncProjectFileV1, studioId?: string): { studio: CadDocument; matched: boolean } {
  if (studioId?.trim()) {
    const query = studioId.trim();
    const byId = project.studios.find(studio => studio.id === query);
    if (byId) return { studio: byId, matched: true };
    const lower = query.toLowerCase();
    const byName = project.studios.find(studio => studio.name.trim().toLowerCase() === lower);
    if (byName) return { studio: byName, matched: true };
    return { studio: project.studios[0]!, matched: false };
  }
  const active = (project.activeStudioId && project.studios.find(studio => studio.id === project.activeStudioId)) || project.studios[0]!;
  return { studio: active, matched: true };
}

function buildPreviewStudioSummaries(
  project: CamncProjectFileV1,
  studioSizes?: Record<string, [number, number, number]>
): PreviewStudioSummary[] | undefined {
  if (project.studios.length <= 1) return undefined;
  return project.studios.map(studio => ({
    id: studio.id,
    name: studio.name,
    partCount: activePartCount(studio),
    ...(studioSizes?.[studio.id] && { overallSize: studioSizes[studio.id] }),
  }));
}

function previewMetadataFromDecoded(decoded: DecodedAssemblyPreview): {
  overallSize?: [number, number, number];
  parts: Array<{ name: string; thickness: number; outline: [number, number] }>;
} {
  const mins = [Infinity, Infinity, Infinity];
  const maxs = [-Infinity, -Infinity, -Infinity];
  for (const mesh of decoded.meshes) {
    for (let i = 0; i + 2 < mesh.positions.length; i += 3) {
      for (let axis = 0; axis < 3; axis++) {
        const v = mesh.positions[i + axis]!;
        if (v < mins[axis]!) mins[axis] = v;
        if (v > maxs[axis]!) maxs[axis] = v;
      }
    }
  }
  const overallSize = Number.isFinite(mins[0]!)
    ? ([0, 1, 2].map(axis => Math.round((maxs[axis]! - mins[axis]!) * 100) / 100) as [number, number, number])
    : undefined;
  const parts = decoded.parts.map(part => ({
    name: part.name,
    thickness: Math.round(part.thickness * 10) / 10,
    outline: [Math.round(part.size[0] * 10) / 10, Math.round(part.size[1] * 10) / 10] as [number, number],
  }));
  return { ...(overallSize && { overallSize }), parts };
}

/** Build serialized 3D preview meshes without ever failing a draft save if a part cannot be meshed in Workers. */
export async function tryBuildRemotePreview(document: CadDocument, title: string): Promise<SerializedAssemblyPreview | undefined> {
  try {
    await initializeCadSolver({ wasmModule: planegcsWasmModule });
    return buildAssemblyPreview(document, title);
  } catch {
    return undefined;
  }
}

export interface PreviewStructuredOptions {
  studioId?: string;
  maxInlineChars?: number;
  studioSizes?: Record<string, [number, number, number]>;
}

/** Attach inline 3D preview meshes when compact, or mark as deferred so the iframe fetches via read_design_preview. */
export async function previewStructuredFields(
  input: CadDocument | CamncProjectFileV1,
  title: string,
  optionsOrMaxChars: number | PreviewStructuredOptions = kMaxInlinePreviewChars
): Promise<{
  preview?: SerializedAssemblyPreview;
  previewDeferred?: true;
  studios?: PreviewStudioSummary[];
  activeStudioId?: string;
}> {
  const options: PreviewStructuredOptions =
    typeof optionsOrMaxChars === 'number' ? { maxInlineChars: optionsOrMaxChars } : optionsOrMaxChars;
  const maxInlineChars = options.maxInlineChars ?? kMaxInlinePreviewChars;
  const project = parseCamncProjectFile(input);
  const { studio } = selectProjectStudio(project, options.studioId);
  const studios = buildPreviewStudioSummaries(project, options.studioSizes);
  const studioFields = studios ? { studios, activeStudioId: studio.id } : {};

  const preview = await tryBuildRemotePreview(studio, studio.name || title);
  if (!preview) return studioFields;
  if (JSON.stringify(preview).length <= maxInlineChars) {
    return { ...studioFields, preview };
  }
  return { ...studioFields, previewDeferred: true };
}

function resolveSessionTitle(project: CamncProjectFileV1): string {
  const trimmed = project.name?.trim() ?? '';
  if (trimmed && !/^untitled(?:\s+design|\s+project)?$/i.test(trimmed)) return trimmed;
  const first = project.studios[0]!;
  const namedPart = first.parts.find(part => part.name.trim() && !/^part\s+1$/i.test(part.name.trim()));
  return namedPart?.name.trim() || 'camNC Design';
}

async function resolvePreviewSource(
  env: Env,
  userId: string,
  args: { draftId?: string; sessionId?: string; studioId?: string }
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
      activeStudioId: string;
      studios?: PreviewStudioSummary[];
    }
  | { ok: false; error: string }
> {
  const baseUrl = env.CAMNC_APP_URL.replace(/\/+$/, '');
  if (args.draftId !== undefined) {
    const draft = await getAgentDraftById(env.DB, args.draftId, userId);
    if (!draft) return { ok: false, error: 'Unknown or expired draftId.' };
    const project = parseCamncProjectFile(JSON.parse(draft.documentJson));
    const { studio, matched } = selectProjectStudio(project, args.studioId);
    if (args.studioId !== undefined && !matched) {
      return { ok: false, error: `Unknown studioId "${args.studioId}" in this project.` };
    }
    const studios = buildPreviewStudioSummaries(project);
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
      document: studio,
      activeStudioId: studio.id,
      ...(studios && { studios }),
    };
  }
  if (args.sessionId !== undefined) {
    const session = await getAgentSession(env.DB, args.sessionId, userId);
    if (!session) return { ok: false, error: 'Unknown or expired sessionId.' };
    if (!session.latestCandidate) return { ok: false, error: 'No passing candidate has been checked in this session yet.' };
    const project = parseCamncProjectFile(session.latestCandidate.project ?? session.latestCandidate.document);
    const { studio, matched } = selectProjectStudio(project, args.studioId);
    if (args.studioId !== undefined && !matched) {
      return { ok: false, error: `Unknown studioId "${args.studioId}" in this project.` };
    }
    const studios = buildPreviewStudioSummaries(project);
    return {
      ok: true,
      title: resolveSessionTitle(project),
      sessionId: session.id,
      document: studio,
      activeStudioId: studio.id,
      ...(studios && { studios }),
    };
  }
  const latest = await getLatestAgentDraftForUser(env.DB, userId);
  if (!latest) return { ok: false, error: 'No finalized camNC design draft found yet. Finalize a design first.' };
  const project = parseCamncProjectFile(JSON.parse(latest.documentJson));
  const { studio, matched } = selectProjectStudio(project, args.studioId);
  if (args.studioId !== undefined && !matched) {
    return { ok: false, error: `Unknown studioId "${args.studioId}" in this project.` };
  }
  const studios = buildPreviewStudioSummaries(project);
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
    document: studio,
    activeStudioId: studio.id,
    ...(studios && { studios }),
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
        studioId: z.string().min(1).optional().describe('Optional Part Studio ID or name for multi-studio projects.'),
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
          ...(resolved.studios && { studios: resolved.studios, activeStudioId: resolved.activeStudioId }),
          displayNote:
            'Interactive 3D preview widget rendered with exact CAD geometry; do not search for or embed external web or product images.',
        };
        const previewFields = await previewStructuredFields(resolved.document, resolved.title);
        const decoded = previewFields.preview ? deserializeAssemblyPreview(previewFields.preview) : undefined;
        const summaryFields = decoded ? previewMetadataFromDecoded(decoded) : undefined;
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(meta) }],
          structuredContent: { ...meta, ...summaryFields, ...previewFields },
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
        studioId: z.string().min(1).optional(),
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
        const preview = buildAssemblyPreview(resolved.document, resolved.document.name || resolved.title);
        const decoded = deserializeAssemblyPreview(preview);
        const { overallSize, parts } = previewMetadataFromDecoded(decoded);
        return {
          content: [
            {
              type: 'text' as const,
              text: `Loaded 3D preview for ${resolved.document.name || resolved.title} (${preview.meshes.length} bodies).`,
            },
          ],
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
            ...(resolved.studios && { studios: resolved.studios, activeStudioId: resolved.activeStudioId }),
            ...(overallSize && { overallSize }),
            parts,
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
