import { registerAppResource, registerAppTool } from '@modelcontextprotocol/ext-apps/server';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/cfworker';
import {
  createCadDocument,
  createCadPart,
  initializeCadSolver,
  parseCadDocument,
  parseCamncProjectFile,
  type CadDocument,
} from '@wbcnc/cad';
import {
  assistantExamples,
  checkNextStep,
  compactCheckReport,
  createAssistantScriptSession,
  normalizeAssistantViews,
  readAssistantGuide,
  readAssistantReport,
  requestedCutter,
  validateAssistantRequirements,
  type AssistantRequirements,
  type CadSandbox,
} from '@wbcnc/cad-assistant-core';
import { compactCadReport, inspectCadDocument, renderCadSvg, type CadEditResult, type CadReport } from '@wbcnc/cad-script';
import { z } from 'zod';
import type { BridgeOpenDesignResponse } from './bridge';
import type { Env } from './env';
import { evaluateAcceptance, finalizeAndPersistDraft, hasActionableGeometryWarnings, resolveEffectiveCheckBit } from './finalizeDraft';
import planegcsWasmModule from './generated/planegcs.wasm';
import { buildRemoteMcpInstructions } from './instructions';
import { MCP_PREVIEW_MIME_TYPE, MCP_PREVIEW_RESOURCE_URI, renderPreviewWidgetHtml } from './previewWidget';
import { registerRemotePreviewTools, REMOTE_PREVIEW_TOOL_META } from './previewTools';
import { buildStoredProjectReport, evaluateProjectCheck, isStoredProjectReport, readProjectAssistantReport } from './projectSession';
import { rasterizeSvgToPngBase64 } from './rasterize';
import { createCadSandbox, type CadSandboxFactoryOptions, type ProjectAwareCadSandbox, type SandboxDrawing } from './sandbox';
import { registerSettingsTools } from './settingsTools';
import {
  createAgentSession,
  createInMemoryAgentSession,
  getAgentDraftById,
  getAgentSession,
  saveAgentSession,
  type AgentSessionRow,
  type StoredScriptRecord,
  type StoredSessionState,
} from './store';

export interface McpServerDependencies {
  createSandbox?: (env: Env, userId: string) => CadSandbox;
  sandboxOptions?: CadSandboxFactoryOptions;
  rasterizeSvg?: (svg: string) => Promise<string>;
}

const textResult = (value: unknown, isError = false) => ({
  content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value) }],
  ...(isError && { isError: true }),
});

function createBlankStudioDocument(): CadDocument {
  const doc = createCadDocument();
  doc.parts.push(createCadPart('Part 1'));
  return doc;
}

async function resolveScriptInSession(
  baseDoc: CadDocument,
  state: StoredSessionState,
  input: Record<string, unknown>
): Promise<{ record: StoredScriptRecord; reused: boolean }> {
  const hasSource = Object.hasOwn(input, 'source') && input.source !== undefined;
  const hasRecipe = Object.hasOwn(input, 'recipe') && input.recipe !== undefined;
  const hasScriptId = Object.hasOwn(input, 'scriptId') && input.scriptId !== undefined;
  const count = Number(hasSource) + Number(hasRecipe) + Number(hasScriptId);
  if (count !== 1) {
    throw new Error('Choose exactly one of source, recipe, or scriptId.');
  }

  const session = createAssistantScriptSession(baseDoc);
  if (hasSource) {
    const record = await session.resolve({ source: input.source });
    return { record: { ...record }, reused: false };
  }
  if (hasRecipe) {
    const record = await session.resolve({
      recipe: input.recipe,
      ...(input.parameters !== undefined && { parameters: input.parameters }),
    });
    return { record: { ...record }, reused: false };
  }

  const previous = state.scripts.find(s => s.scriptId === input.scriptId);
  if (!previous) {
    throw new Error('Unknown scriptId in this design session.');
  }
  if (input.expectedHash !== undefined && input.expectedHash !== previous.hash) {
    throw new Error('Script hash does not match this immutable revision.');
  }
  if (input.patches === undefined) {
    return { record: previous, reused: true };
  }
  if (input.expectedHash !== previous.hash) {
    throw new Error('Patches require the expectedHash of the script being repaired.');
  }
  // Seed a temporary session with previous.source so cad-assistant-core enforces identical patch/limit/hash rules.
  const seeded = await session.resolve({ source: previous.source });
  const patched = await session.resolve({
    scriptId: seeded.scriptId,
    expectedHash: seeded.hash,
    patches: input.patches,
  });
  return { record: { ...patched }, reused: false };
}

function emptyReport(): CadReport {
  return { ok: true, status: 'valid', errors: [], warnings: [], parts: [] };
}

export function createMcpServer(env: Env, userId: string, deps: McpServerDependencies = {}): McpServer {
  const sandbox = deps.createSandbox ? deps.createSandbox(env, userId) : createCadSandbox(env, userId, deps.sandboxOptions);
  const rasterize = deps.rasterizeSvg ?? ((svg: string) => rasterizeSvgToPngBase64(svg, 800));

  const server = new McpServer(
    { name: 'camnc-mcp', version: '1.0.0' },
    {
      instructions: buildRemoteMcpInstructions(),
      jsonSchemaValidator: new CfWorkerJsonSchemaValidator(),
    }
  );

  const previewResourceMeta = {
    ui: { prefersBorder: false },
    'openai/widgetDescription':
      'Interactive rotatable 3D CAD viewer showing the exact camNC geometry, exploded/flat views, parts list, warnings, and Open in camNC link. Never search the web for reference/product photos or embed external images to illustrate this design.',
  };

  registerAppResource(
    server,
    'camnc-preview',
    MCP_PREVIEW_RESOURCE_URI,
    {
      title: 'camNC Design Preview',
      description: 'Interactive rotatable 3D preview widget for finalized camNC designs and proposals.',
      mimeType: MCP_PREVIEW_MIME_TYPE,
      _meta: previewResourceMeta,
    },
    async () => ({
      contents: [
        {
          uri: MCP_PREVIEW_RESOURCE_URI,
          mimeType: MCP_PREVIEW_MIME_TYPE,
          text: renderPreviewWidgetHtml(),
          _meta: previewResourceMeta,
        },
      ],
    })
  );

  registerSettingsTools(server, env, userId);
  registerRemotePreviewTools(server, env, userId);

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

  registerAppTool(
    server,
    'check_design',
    {
      description:
        'Check a candidate against the session base design without modifying the open design. Supports both single joined assemblies (export default design(d => { ... })) and multi-studio sets milled on one sheet (export default project("Name", p => { p.studio("A", d => ...); p.studio("B", d => ...); }) with p.existingStudio / p.removeStudio for follow-ups). Each p.studio("Tab", d => ...) must build one complete 3D assembled object (e.g. 2-part cross-slotted Tree/Star/Bell with style: "half", 5-part finger-jointed Pen Cup/Cable Tray with style: "fingers", or 3D Phone Stand)—never split mating halves across tabs or submit a 1-part flat silhouette for a 3D stand/cup/box. Auto-finalizes, saves the draft in camNC, and renders the interactive 3D preview widget when passing cleanly (omit finalize). Do not call get_app_settings, get_open_design, cad_script_guide, or cad_script_example before your first check_design. Supply exactly one of source, recipe+parameters, or scriptId (+ expectedHash and patches for repairs).',
      inputSchema: {
        sessionId: z.string().optional().describe('Session ID from an earlier check_design or get_open_design call.'),
        baseDraftId: z
          .string()
          .min(1)
          .optional()
          .describe('Optional finalized draft ID to start a new editing session from (single or multi-studio).'),
        source: z
          .string()
          .optional()
          .describe(
            'Plain JS CAD script. Single joined assembly: import { design } from "@wbcnc/cad-script"; export default design(d => { ... }); Multi-studio project (one complete 3D assembled object per Part Studio tab, nested onto one sheet in Boards): import { project } from "@wbcnc/cad-script"; export default project("Name", p => { p.studio("Tab A", d => { ... }); p.studio("Tab B", d => { ... }); }); Keep mating halves/walls joined with d.joint in the same studio—never split halves across tabs or strip drawOn/d.joint into flat unjoined plates. Follow-up edits/additions keeping untouched tabs: use p.existingStudio("Tab", d => ...) and/or p.removeStudio("Old Tab") (pair p.studio("New Tab", d => ...) with either one).'
          ),
        recipe: z.enum(['pebble-tray', 'cupboard']).optional(),
        parameters: z.record(z.unknown()).optional(),
        scriptId: z.string().optional(),
        expectedHash: z.string().optional(),
        patches: z
          .array(z.object({ oldText: z.string(), newText: z.string() }).strict())
          .max(20)
          .optional(),
        views: z
          .union([z.boolean(), z.array(z.enum(['iso', 'top', 'front', 'right'])).max(4)])
          .optional()
          .describe(
            'Views to render as PNGs: "iso" for 3D shaded isometric, "top"/"front"/"right" for orthographic, true for top/front/right, false for none. Passing checks automatically render ["iso"] when omitted.'
          ),
        bit: z.number().min(0.5).max(25).optional().describe('Flat cutter diameter in mm (0.5–25).'),
        finalize: z
          .boolean()
          .optional()
          .describe(
            'Auto-finalizes and renders the 3D preview widget by default when geometry passes cleanly. Pass true to force complete CAM verification now, or false to stop at geometry-only.'
          ),
        title: z.string().max(120).optional().describe('Optional title used when auto-finalizing the draft.'),
        summary: z.string().max(1000).optional().describe('Optional summary used when auto-finalizing the draft.'),
        requirements: z
          .record(z.unknown())
          .optional()
          .describe(
            'Optional strict acceptance checks (omit on first drafts or approximate sizes like "ca 10 cm"; use part.expect inside the script instead). Multi-part keys: assemblyWidth, assemblyDepth, assemblyHeight, sourcePartCount, thickness. Single-part only: width, height, pocketDepth, minimumFloor, minimumWall, holeCount, pocketCount.'
          ),
        requestText: z
          .string()
          .optional()
          .describe(
            'User request or follow-up (including explicit joinery/construction choices, cutter size, or confirmation of two-sided milling / custom seating—spell out what was confirmed, not just "Yes") for seating, stability, cutter-fit, and milling-side checks.'
          ),
      },
      annotations: {
        title: 'Check design',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: REMOTE_PREVIEW_TOOL_META,
    },
    async args => {
      try {
        if (args.sessionId && args.baseDraftId) {
          return textResult('Supply either sessionId or baseDraftId, not both.', true);
        }
        const isNewSession = !args.sessionId;
        let session: AgentSessionRow;
        if (args.sessionId) {
          const existing = await getAgentSession(env.DB, args.sessionId, userId);
          if (!existing) {
            return textResult('Unknown or expired sessionId. Omit sessionId or call get_open_design to start a new session.', true);
          }
          session = existing;
        } else if (args.baseDraftId) {
          const baseDraft = await getAgentDraftById(env.DB, args.baseDraftId, userId);
          if (!baseDraft) {
            return textResult('Unknown or expired baseDraftId.', true);
          }
          const parsedBase = parseCamncProjectFile(JSON.parse(baseDraft.documentJson));
          const activeStudio = parsedBase.studios.find(studio => studio.id === parsedBase.activeStudioId) ?? parsedBase.studios[0]!;
          session = createInMemoryAgentSession({
            userId,
            baseDoc: activeStudio,
            ...(parsedBase.studios.length > 1 && { baseProject: parsedBase }),
            targetDocId: null,
          });
        } else {
          // Defer D1 insert until after validation + check so invalid inputs write 0 rows and Turn 1 persists in 1 batch.
          session = createInMemoryAgentSession({
            userId,
            baseDoc: createBlankStudioDocument(),
            targetDocId: null,
          });
        }

        const nextState: StoredSessionState = {
          scripts: [...session.state.scripts],
          ...(session.state.requirements && { requirements: session.state.requirements }),
          ...(session.state.requests && { requests: [...session.state.requests] }),
          ...(session.state.lastBit !== undefined && { lastBit: session.state.lastBit }),
          ...(session.state.consecutiveStabilityFailures !== undefined && {
            consecutiveStabilityFailures: session.state.consecutiveStabilityFailures,
          }),
        };

        if (args.requirements !== undefined) {
          nextState.requirements = validateAssistantRequirements(args.requirements as AssistantRequirements);
        }
        if (args.requestText && args.requestText.trim()) {
          const trimmed = args.requestText.trim();
          const currentRequests = nextState.requests ?? [];
          if (currentRequests.at(-1) !== trimmed) {
            nextState.requests = [...currentRequests, trimmed];
          }
        }
        if (args.bit !== undefined) {
          nextState.lastBit = args.bit;
        }
        const requests = nextState.requests ?? [];
        const initialBit = args.bit ?? nextState.lastBit ?? requestedCutter(requests);

        const scriptInput: Record<string, unknown> = {};
        if (args.source !== undefined) scriptInput.source = args.source;
        if (args.recipe !== undefined) scriptInput.recipe = args.recipe;
        if (args.parameters !== undefined) scriptInput.parameters = args.parameters;
        if (args.scriptId !== undefined) scriptInput.scriptId = args.scriptId;
        if (args.expectedHash !== undefined) scriptInput.expectedHash = args.expectedHash;
        if (args.patches !== undefined) scriptInput.patches = args.patches;

        const { record, reused } = await resolveScriptInSession(session.baseDoc, nextState, scriptInput);
        if (!reused) {
          if (nextState.scripts.length >= 60) {
            return textResult('The script session has reached its stored script limit (60). Start a new session.', true);
          }
          nextState.scripts.push(record);
        }

        const explicitViews = args.views !== undefined;
        const requestedViews = normalizeAssistantViews(args.views ?? false);
        const baseInput = session.baseProject ? structuredClone(session.baseProject) : structuredClone(session.baseDoc);
        const checkOutcome =
          'checkScript' in sandbox && typeof sandbox.checkScript === 'function'
            ? await (sandbox as ProjectAwareCadSandbox).checkScript!(record.source, baseInput, {
                views: requestedViews.length ? requestedViews : false,
                ...(initialBit !== undefined && { bit: initialBit }),
                toolpaths: false,
              })
            : {
                kind: 'single' as const,
                result: await sandbox.check(record.source, structuredClone(session.baseDoc), {
                  views: requestedViews.length ? requestedViews : false,
                  ...(initialBit !== undefined && { bit: initialBit }),
                  toolpaths: false,
                }),
              };

        if (
          checkOutcome.kind === 'project' &&
          (!checkOutcome.result.ok || checkOutcome.result.studios.length !== 1 || Boolean(checkOutcome.result.scriptError))
        ) {
          const checkedProject = checkOutcome.result;
          const baseProject = session.baseProject ?? parseCamncProjectFile(session.baseDoc);
          const evaluated = await evaluateProjectCheck({
            checkedProject,
            baseProject,
            requests,
            requirements: nextState.requirements,
            explicitBit: args.bit,
            lastBit: nextState.lastBit,
            db: env.DB,
            userId,
            record,
            previousReport: session.latestReport,
          });

          if (evaluated.stabilityBlocked) {
            nextState.consecutiveStabilityFailures = (nextState.consecutiveStabilityFailures ?? 0) + 1;
          }

          const shouldAutoFinalize =
            evaluated.passed &&
            evaluated.candidateRecord !== null &&
            args.finalize !== false &&
            (args.finalize === true || !evaluated.hasActionableWarnings);

          const persistProjectSession = () =>
            saveAgentSession(env.DB, {
              session,
              userId,
              state: nextState,
              latestScriptId: record.scriptId,
              latestCandidate: evaluated.candidateRecord,
              latestReport: checkedProject.scriptError ? (session.latestReport ?? evaluated.storedReport) : evaluated.storedReport,
              isNewSession,
            });

          if (!shouldAutoFinalize) {
            await persistProjectSession();
          }

          const renderProjectImages = async (): Promise<Array<{ type: 'image'; data: string; mimeType: 'image/png' }>> => {
            const images: Array<{ type: 'image'; data: string; mimeType: 'image/png' }> = [];
            const viewsToRender = !explicitViews && evaluated.passed ? normalizeAssistantViews(['iso']) : requestedViews;
            const studiosForViews = checkedProject.studios.slice(0, 4);
            for (let i = 0; i < studiosForViews.length; i++) {
              const studio = studiosForViews[i]!;
              if (viewsToRender.length > 0 && studio.result.parts?.length) {
                const drawings: SandboxDrawing[] = await sandbox.renderViews(studio.result.document, studio.result.parts, {
                  views: viewsToRender,
                });
                for (const drawing of drawings) {
                  const png = drawing.pngBase64 ?? (await rasterize(drawing.svg));
                  images.push({ type: 'image', data: png, mimeType: 'image/png' });
                }
              }
              if (evaluated.studioAcceptances[i]?.hasOpenNotches && args.views !== false && studio.result.parts?.length) {
                const activeFlatParts = studio.result.parts.filter(part => part.outline.length > 0);
                if (activeFlatParts.length > 0) {
                  const flatPng = await rasterize(renderCadSvg(activeFlatParts));
                  images.push({ type: 'image', data: flatPng, mimeType: 'image/png' });
                }
              }
            }
            return images;
          };

          if (shouldAutoFinalize && evaluated.candidateRecord) {
            try {
              const extraImages = await renderProjectImages();
              return await finalizeAndPersistDraft({
                env,
                userId,
                session,
                state: nextState,
                latestScriptId: record.scriptId,
                candidate: evaluated.candidateRecord,
                sandbox,
                title: args.title,
                summary: args.summary,
                record,
                compactGeometryReport: { studios: evaluated.compactStudios },
                extraImages,
                isNewSession,
                fallbackReportOnMismatch: session.latestReport ?? evaluated.storedReport,
              });
            } catch (error) {
              await persistProjectSession().catch(() => {});
              throw error;
            }
          }

          const extraImages = await renderProjectImages();
          const firstFailed =
            checkedProject.studios.find((s, i) => !s.result.ok || !evaluated.studioAcceptances[i]?.ok) ?? checkedProject.studios[0];
          const firstFailedAcceptance = firstFailed ? evaluated.studioAcceptances[checkedProject.studios.indexOf(firstFailed)] : undefined;
          const payload = {
            ok: evaluated.passed,
            stage: 'geometry-only' as const,
            kind: 'project' as const,
            sessionId: session.id,
            scriptId: record.scriptId,
            hash: record.hash,
            projectName: checkedProject.project.name,
            studios: evaluated.compactStudios,
            ...(checkedProject.scriptError && { scriptError: checkedProject.scriptError }),
            next: checkNextStep({
              ok: evaluated.passed,
              report: firstFailed?.result.report,
              scriptError: checkedProject.scriptError,
              stage: 'geometry-only',
              requirements: firstFailedAcceptance?.checks,
              consecutiveStabilityFailures: nextState.consecutiveStabilityFailures,
            }),
          };
          return {
            content: [{ type: 'text', text: JSON.stringify(payload) }, ...extraImages],
            ...(checkedProject.scriptError && { isError: true }),
          };
        }

        const checked: CadEditResult =
          checkOutcome.kind === 'project'
            ? {
                ...checkOutcome.result.studios[0]!.result,
                ...(session.targetDocId !== null &&
                  !session.baseProject && {
                    document: {
                      ...checkOutcome.result.studios[0]!.result.document,
                      id: session.baseDoc.id,
                    },
                  }),
              }
            : checkOutcome.result;
        const resolvedCheckTitle =
          args.title ??
          (checkOutcome.kind === 'project' && checkOutcome.result.project.name.trim() ? checkOutcome.result.project.name : undefined);

        const effectiveBit = checked.scriptError
          ? initialBit
          : await resolveEffectiveCheckBit({
              explicitBit: args.bit,
              lastBit: nextState.lastBit,
              requests,
              baseDoc: session.baseDoc,
              candidateDoc: checked.document,
              parts: checked.parts ?? [],
              db: env.DB,
              userId,
            });

        const acceptance = evaluateAcceptance({
          requirements: nextState.requirements,
          requests,
          baseDoc: session.baseDoc,
          candidateDoc: checked.document,
          report: checked.report,
          parts: checked.parts,
          bit: effectiveBit,
          scriptError: checked.scriptError,
          stage: 'geometry-only',
        });

        if (acceptance.stabilityBlocked) {
          nextState.consecutiveStabilityFailures = (nextState.consecutiveStabilityFailures ?? 0) + 1;
        }

        const passed = checked.ok && acceptance.ok;
        const storedReport = checked.scriptError
          ? (session.latestReport ?? (checked.report && checked.document ? compactCadReport(checked.document, checked.report) : null))
          : checked.report
            ? compactCadReport(checked.document, checked.report)
            : null;
        const candidateRecord = passed
          ? {
              scriptId: record.scriptId,
              hash: record.hash,
              source: record.source,
              document: checked.document,
              parts: checked.parts,
              report: checked.report,
              ...(effectiveBit !== undefined && { bit: effectiveBit }),
            }
          : null;
        const shouldAutoFinalize =
          passed &&
          candidateRecord !== null &&
          args.finalize !== false &&
          (args.finalize === true || !hasActionableGeometryWarnings(checked.report));

        const persistGeometrySession = () =>
          saveAgentSession(env.DB, {
            session,
            userId,
            state: nextState,
            latestScriptId: record.scriptId,
            latestCandidate: candidateRecord,
            latestReport: storedReport,
            isNewSession,
          });

        // Skip intermediate session write when auto-finalizing; finalizeAndPersistDraft persists the final session state.
        if (!shouldAutoFinalize) {
          await persistGeometrySession();
        }

        const renderExtraImages = async (): Promise<Array<{ type: 'image'; data: string; mimeType: 'image/png' }>> => {
          const images: Array<{ type: 'image'; data: string; mimeType: 'image/png' }> = [];
          const viewsToRender = !explicitViews && passed ? normalizeAssistantViews(['iso']) : requestedViews;
          if (viewsToRender.length > 0 && checked.parts?.length) {
            const drawings: SandboxDrawing[] = await sandbox.renderViews(checked.document, checked.parts, {
              views: viewsToRender,
            });
            for (const drawing of drawings) {
              const png = drawing.pngBase64 ?? (await rasterize(drawing.svg));
              images.push({ type: 'image', data: png, mimeType: 'image/png' });
            }
          }
          // Attach the 2D flat parts view whenever open edge notches occur (unless views:false) so notch locations are unmistakable.
          if (acceptance.hasOpenNotches && args.views !== false && checked.parts?.length) {
            const activeFlatParts = checked.parts.filter(part => part.outline.length > 0);
            if (activeFlatParts.length > 0) {
              const flatPng = await rasterize(renderCadSvg(activeFlatParts));
              images.push({ type: 'image', data: flatPng, mimeType: 'image/png' });
            }
          }
          return images;
        };

        const baseInitialReport = session.latestReport ?? emptyReport();
        const compact = checked.scriptError ? undefined : compactCheckReport(storedReport ?? checked.report, baseInitialReport);

        if (shouldAutoFinalize) {
          try {
            const extraImages = await renderExtraImages();
            return await finalizeAndPersistDraft({
              env,
              userId,
              session,
              state: nextState,
              latestScriptId: record.scriptId,
              candidate: candidateRecord,
              sandbox,
              title: resolvedCheckTitle,
              summary: args.summary,
              record,
              compactGeometryReport: compact,
              extraImages,
              isNewSession,
              fallbackReportOnMismatch: storedReport,
            });
          } catch (error) {
            await persistGeometrySession().catch(() => {});
            throw error;
          }
        }

        const extraImages = await renderExtraImages();

        const payload = {
          ok: passed,
          stage: 'geometry-only' as const,
          sessionId: session.id,
          scriptId: record.scriptId,
          hash: record.hash,
          ...(record.recipe && { recipe: record.recipe, parameters: record.parameters }),
          ...(compact && { report: compact }),
          ...(acceptance.checks.length > 0 && { requirements: { ok: acceptance.ok, checks: acceptance.checks } }),
          ...(checked.scriptError && { scriptError: checked.scriptError }),
          next: checkNextStep({
            ok: passed,
            report: checked.report,
            scriptError: checked.scriptError,
            stage: 'geometry-only',
            requirements: acceptance.checks,
            consecutiveStabilityFailures: nextState.consecutiveStabilityFailures,
          }),
        };

        return {
          content: [{ type: 'text', text: JSON.stringify(payload) }, ...extraImages],
          ...(checked.scriptError && { isError: true }),
        };
      } catch (error) {
        return textResult(error instanceof Error ? error.message : 'check_design failed.', true);
      }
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

  return server;
}

export async function handleMcpRequest(request: Request, env: Env, userId: string, deps: McpServerDependencies = {}): Promise<Response> {
  const server = createMcpServer(env, userId, deps);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    await server.close();
  }
}
