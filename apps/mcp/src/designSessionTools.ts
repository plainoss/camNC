import { registerAppTool } from '@modelcontextprotocol/ext-apps/server';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { initializeCadSolver, parseCadDocument, parseCamncProjectFile, type CadDocument } from '@wbcnc/cad';
import { assistantExamples, readAssistantGuide, readAssistantReport, type CadSandbox } from '@wbcnc/cad-assistant-core';
import { compactCadReport, inspectCadDocument, type CadReport } from '@wbcnc/cad-script';
import { z } from 'zod';
import type { BridgeOpenDesignResponse } from './bridge';
import type { Env } from './env';
import { finalizeAndPersistDraft } from './finalizeDraft';
import planegcsWasmModule from './generated/planegcs.wasm';
import { REMOTE_PREVIEW_TOOL_META } from './previewTools';
import { buildStoredProjectReport, isStoredProjectReport, readProjectAssistantReport } from './projectSession';
import { createAgentSession, getAgentSession } from './store';

const textResult = (value: unknown, isError = false) => ({
  content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value) }],
  ...(isError && { isError: true }),
});

export function registerDesignSessionTools(server: McpServer, env: Env, userId: string, deps: { sandbox: CadSandbox }): void {
  const { sandbox } = deps;

  server.registerTool(
    'cad_script_guide',
    {
      description:
        'Fallback/repair only: read one detailed API section (geometry, editing, variables, folders, assembly, joints, studios, reports) if a check_design attempt fails or needs an undocumented API detail. Do not call before your first check_design.',
      inputSchema: {
        section: z.string().optional().describe('Section name: geometry, editing, variables, folders, assembly, joints, studios, reports'),
      },
      annotations: {
        title: 'CAD script guide',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ section }) => {
      if (!section) {
        return textResult(`${readAssistantGuide()}\nExamples: ${Object.keys(assistantExamples).join(', ')}`);
      }
      const guide = readAssistantGuide(section);
      return textResult(guide, guide.startsWith('Unknown guide section'));
    }
  );

  server.registerTool(
    'cad_script_example',
    {
      description:
        'Fallback/repair only: read a worked CAD script example if a check_design attempt fails or needs an unfamiliar topology. Do not call before your first check_design—common patterns (cross-slotted, slotted-box, interlocking-frame, angled-stand, pitched-dollhouse, multi-studio) are already in instructions.',
      inputSchema: {
        name: z.string().describe('Worked example name'),
      },
      annotations: {
        title: 'CAD script example',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ name }) => {
      if (!Object.hasOwn(assistantExamples, name)) {
        return textResult(`Unknown example ${name}. Available: ${Object.keys(assistantExamples).join(', ')}`, true);
      }
      return textResult(assistantExamples[name]!);
    }
  );

  server.registerTool(
    'get_open_design',
    {
      description:
        'ONLY when the user asks to inspect or modify their currently open camNC design: fetch the linked browser tab design (requires "Chat link" enabled) and start an editing session. Never call for brand-new design requests.',
      inputSchema: {},
      annotations: {
        title: 'Get open design',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async () => {
      const stub = env.DESIGN_BRIDGE.get(env.DESIGN_BRIDGE.idFromName(userId));
      const res = await stub.fetch('https://bridge/internal/open-design', { method: 'POST' });
      const body = (await res.json()) as BridgeOpenDesignResponse;
      if (!body.ok || !body.document) {
        return textResult(body.error ?? 'No open design is linked to chat.', true);
      }

      const parsedProject = parseCamncProjectFile(body.document);
      if (parsedProject.studios.length > 1) {
        const activeStudio = parsedProject.studios.find(studio => studio.id === parsedProject.activeStudioId) ?? parsedProject.studios[0]!;
        let storedReport = null;
        const inspectedStudios: Array<{ id: string; name: string; document: CadDocument; report: CadReport }> = [];
        try {
          await initializeCadSolver({ wasmModule: planegcsWasmModule });
          for (const studio of parsedProject.studios) {
            const inspected = await inspectCadDocument(studio, new Map(), { toolpaths: false });
            inspectedStudios.push({ id: studio.id, name: studio.name, document: inspected.document, report: inspected.report });
          }
          storedReport = buildStoredProjectReport(parsedProject, inspectedStudios);
        } catch {
          // Keep get_open_design resilient even if a studio cannot be solved yet.
        }
        const activeStoredReport = storedReport?.studios.find(studio => studio.id === activeStudio.id)?.report ?? null;
        const session = await createAgentSession(env.DB, {
          userId,
          baseDoc: activeStudio,
          baseProject: parsedProject,
          targetDocId: activeStudio.id,
          latestReport: storedReport,
        });
        return textResult({
          sessionId: session.id,
          mode: 'proposal',
          kind: 'project',
          projectName: parsedProject.name,
          activeStudioId: parsedProject.activeStudioId,
          documentId: activeStudio.id,
          name: parsedProject.name,
          revision: activeStudio.revision,
          studios: parsedProject.studios.map(studio => {
            const sr = storedReport?.studios.find(item => item.id === studio.id)?.report;
            return {
              id: studio.id,
              name: studio.name,
              revision: studio.revision,
              parts: studio.parts.map(part => ({
                id: part.id,
                name: part.name,
                thickness: part.thickness,
                extrude: part.extrude !== false,
              })),
              ...(sr && 'featureList' in sr && { featureList: sr.featureList }),
            };
          }),
          parts: activeStudio.parts.map(part => ({
            id: part.id,
            name: part.name,
            thickness: part.thickness,
            extrude: part.extrude !== false,
          })),
          folders: (activeStudio.folders ?? []).map(folder => ({ id: folder.id, name: folder.name })),
          ...(activeStoredReport && 'featureList' in activeStoredReport && { featureList: activeStoredReport.featureList }),
          ...(storedReport && {
            detail: 'Multi-studio project loaded. Call read_design_report with studio and section/part to inspect details.',
          }),
        });
      }

      const baseDoc = parseCadDocument(parsedProject.studios[0]);
      let initialReport: ReturnType<typeof compactCadReport> | null = null;
      let inspectedPartIds: string[] | null = null;
      try {
        await initializeCadSolver({ wasmModule: planegcsWasmModule });
        const inspected = await inspectCadDocument(baseDoc, new Map(), { toolpaths: false });
        initialReport = compactCadReport(inspected.document, inspected.report);
        inspectedPartIds = inspected.document.parts.map(part => part.id);
      } catch {
        // Keep get_open_design resilient even if the open document cannot be solved yet.
      }
      const reportedByPartId = new Map(
        inspectedPartIds && initialReport
          ? inspectedPartIds.flatMap((id, index) => {
              const reported = initialReport.parts[index];
              return reported ? [[id, reported] as const] : [];
            })
          : []
      );
      const session = await createAgentSession(env.DB, {
        userId,
        baseDoc,
        targetDocId: baseDoc.id,
        latestReport: initialReport,
      });

      return textResult({
        sessionId: session.id,
        mode: 'proposal',
        documentId: baseDoc.id,
        name: baseDoc.name,
        revision: baseDoc.revision,
        parts: baseDoc.parts.map(part => {
          const reported = reportedByPartId.get(part.id);
          const profileSketch = reported?.sketches[0];
          const sketchName =
            profileSketch && 'name' in profileSketch && typeof profileSketch.name === 'string' ? profileSketch.name : part.sketchName;
          return {
            id: part.id,
            ...(reported?.ref && { ref: reported.ref }),
            name: part.name,
            ...(sketchName && { sketchName }),
            thickness: part.thickness,
            extrude: part.extrude !== false,
            ...(reported && 'addTo' in reported && reported.addTo ? { addTo: reported.addTo } : {}),
          };
        }),
        folders: (baseDoc.folders ?? []).map(folder => ({ id: folder.id, name: folder.name })),
        ...(initialReport && {
          featureList: initialReport.featureList,
          detail:
            'Initial report recorded. Call read_design_report with section or part/sketch name to inspect entity handles, endpoints, and regions.',
        }),
      });
    }
  );

  server.registerTool(
    'read_design',
    {
      description: 'Read exact stored JavaScript source in a session for exact-match repair. Omit scriptId for the latest checked script.',
      inputSchema: {
        sessionId: z.string(),
        scriptId: z.string().optional(),
      },
      annotations: {
        title: 'Read design script',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ sessionId, scriptId }) => {
      const session = await getAgentSession(env.DB, sessionId, userId);
      if (!session) return textResult('Unknown or expired sessionId.', true);
      const targetId = scriptId ?? session.latestScriptId;
      if (!targetId) return textResult('No script has been checked in this session yet.', true);
      const found = session.state.scripts.find(item => item.scriptId === targetId);
      if (!found) return textResult('Unknown scriptId in this design session.', true);
      return textResult(found.source);
    }
  );

  server.registerTool(
    'read_design_report',
    {
      description:
        'Read detailed report data on demand. Sections: summary, parts, featureList, assembly, steps, errors, warnings. Filter by studio (in multi-studio projects) or part/sketch name/handle.',
      inputSchema: {
        sessionId: z.string(),
        studio: z.string().optional().describe('Part Studio name or ID when inspecting a multi-studio project.'),
        section: z.string().optional(),
        part: z.string().optional(),
      },
      annotations: {
        title: 'Read design report',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ sessionId, studio, section, part }) => {
      const session = await getAgentSession(env.DB, sessionId, userId);
      if (!session) return textResult('Unknown or expired sessionId.', true);
      if (!session.latestReport) return textResult('No report has been recorded in this session yet.', true);
      if (isStoredProjectReport(session.latestReport)) {
        return textResult(readProjectAssistantReport(session.latestReport, { studio, section, part }));
      }
      return textResult(readAssistantReport(session.latestReport, { section, part }));
    }
  );

  registerAppTool(
    server,
    'finalize_design',
    {
      description:
        'Only call if check_design returned stage: "geometry-only": run the complete CAM check on the latest passing candidate, save the draft in camNC, notify open tabs, render the interactive 3D preview widget, and return a clickable Open in camNC URL. Do not call if check_design already returned stage: "complete". Do not search for or embed external reference/product images in your reply.',
      inputSchema: {
        sessionId: z.string(),
        title: z.string().max(120).optional(),
        summary: z.string().max(1000).optional(),
      },
      annotations: {
        title: 'Finalize design',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: REMOTE_PREVIEW_TOOL_META,
    },
    async ({ sessionId, title, summary }) => {
      try {
        const session = await getAgentSession(env.DB, sessionId, userId);
        if (!session) return textResult('Unknown or expired sessionId.', true);
        const candidate = session.latestCandidate;
        if (!candidate) {
          return textResult('Check passing geometry with check_design before calling finalize_design.', true);
        }

        return await finalizeAndPersistDraft({
          env,
          userId,
          session,
          state: session.state,
          latestScriptId: session.latestScriptId,
          candidate,
          sandbox,
          title,
          summary,
        });
      } catch (error) {
        return textResult(error instanceof Error ? error.message : 'finalize_design failed.', true);
      }
    }
  );
}
