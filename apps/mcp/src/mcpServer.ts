import { registerAppResource, registerAppTool } from '@modelcontextprotocol/ext-apps/server';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/cfworker';
import { createCadDocument, createCadPart, initializeCadSolver, parseCadDocument, type CadDocument } from '@wbcnc/cad';
import {
  assistantExamples,
  assistantGuide,
  assistantInstructions,
  checkAssistantRequirements,
  checkNextStep,
  compactCheckReport,
  createAssistantScriptSession,
  cutterCheck,
  cutterFitNotes,
  evaluateDesignStability,
  evaluateMillingSides,
  evaluateSeatingConstruction,
  fixedSizeWarnings,
  kDefaultCheckBit,
  normalizeAssistantViews,
  readAssistantGuide,
  readAssistantReport,
  stripUnusedStarterPart,
  structuralWarnings,
  validateAssistantRequirements,
  type AssistantRequirementCheck,
  type AssistantRequirements,
  type CadSandbox,
} from '@wbcnc/cad-assistant-core';
import { compactCadReport, inspectCadDocument, renderCadSvg, type CadReport, type CadReportIssue } from '@wbcnc/cad-script';
import { z } from 'zod';
import type { BridgeOpenDesignResponse } from './bridge';
import type { Env } from './env';
import planegcsWasmModule from './generated/planegcs.wasm';
import { MCP_PREVIEW_MIME_TYPE, MCP_PREVIEW_RESOURCE_URI, renderPreviewWidgetHtml } from './previewWidget';
import { previewStructuredFields, registerRemotePreviewTools, REMOTE_PREVIEW_TOOL_META } from './previewTools';
import { rasterizeSvgToPngBase64 } from './rasterize';
import { appendUniqueWarnings, createCadSandbox, type CadSandboxFactoryOptions, type SandboxDrawing } from './sandbox';
import { registerSettingsTools } from './settingsTools';
import { preserveStableIdsByName } from './stableIds';
import {
  createAgentSession,
  getAgentSession,
  getLatestAgentDraftDocument,
  updateAgentSession,
  upsertAgentDraft,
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

function buildRemoteMcpInstructions(): string {
  const adapted = assistantInstructions
    .replace(
      'Always run check_design (or check_svg for SVG geometry) before offering a proposal. Every attempt starts from the same open design.',
      'Always run check_design before calling finalize_design. Every attempt starts from the same session base design.'
    )
    .replace(
      'Your final response must begin with "Proposal:" or "Question:" followed by a nonempty explanation. Summarize verified dimensions, important warnings and lost cuts or joints.',
      'After check_design passes and any requested views look right, call finalize_design to persist the draft, notify camNC, and get a clickable Open in camNC link. Summarize verified dimensions, warnings, and the clickable link.'
    );
  return `${adapted}

Remote MCP workflow:
- To modify the user's open design in camNC, call get_open_design first (requires the user's "Chat link" toggle to be enabled in camNC) to obtain a sessionId.
- To create a brand-new design, omit sessionId on your first check_design call, then pass the returned sessionId on subsequent repairs.
- Reuse scriptId + expectedHash + short exact oldText/newText patches on repairs instead of resending full source.
- Pass the user's request (and any follow-up confirmations such as custom seating joinery, non-default construction choices, cutter size, or consent to two-sided milling) in check_design's requestText so acceptance checks honor their explicit preferences. Because the server does not see your chat transcript, spell out what was confirmed (for example "User confirmed two-sided milling is acceptable" or "User confirmed custom glued chair", not just "Yes").
- Use preview_design to re-open or display an interactive rotatable 3D preview of a finalized draft or checked session candidate inside chat.
- Both finalize_design and preview_design already render an interactive 3D preview widget of the exact CAD geometry inside chat. Never run web/image searches, never generate illustrative images, and never embed external product or reference photos (including inline image cards) to illustrate a camNC design—external images will not match the generated CAD model.
- Use get_app_settings and update_app_settings to inspect or configure the user's camNC bits (built-in bits include 1/8" flat 3.175mm, 1/8" compression, 3 mm flat, 6 mm flat, 8 mm flat, and 6 mm ball end), per-bit cutting data, clamp/screw hold hardware, machine bounds, controller connection, machine preferences, macros, and visualizer/depth settings; updates persist to the user's account and sync live to open camNC tabs.
- Never generate G-code or claim machining acceptance.

Core script reference:
${assistantGuide}
Examples: ${Object.keys(assistantExamples).join(', ')}`;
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

function overallAssemblySize(report: CadReport): [number, number, number] | undefined {
  const bodies = report.assembly?.parts ?? [];
  if (!bodies.length) return undefined;
  return [0, 1, 2].map(axis => {
    const min = Math.min(...bodies.map(body => body.at[axis]!));
    const max = Math.max(...bodies.map(body => body.at[axis]! + body.size[axis]!));
    return Math.round((max - min) * 100) / 100;
  }) as [number, number, number];
}

function evaluateAcceptance(params: {
  requirements?: AssistantRequirements;
  requests: readonly string[];
  baseDoc: CadDocument;
  candidateDoc: CadDocument;
  report?: CadReport;
  parts?: readonly import('@wbcnc/cad').EvaluatedCadPart[];
  bit?: number;
  scriptError?: string;
  stage: 'geometry-only' | 'complete';
}): { ok: boolean; checks: AssistantRequirementCheck[]; stabilityBlocked: boolean; hasOpenNotches: boolean } {
  const req = params.requirements;
  const confirmed =
    req && Object.keys(req).length > 0
      ? params.report && params.parts
        ? checkAssistantRequirements(req, params.baseDoc, params.candidateDoc, params.report, params.parts)
        : {
            ok: false,
            checks: [{ requirement: 'trusted geometry', passed: false, message: 'The checker did not supply trusted evaluated geometry.' }],
          }
      : { ok: true, checks: [] };

  const stability =
    params.report && params.parts?.length
      ? evaluateDesignStability({
          base: params.baseDoc,
          document: params.candidateDoc,
          report: params.report,
          parts: params.parts,
          requests: params.requests,
          bit: params.bit,
          stage: params.stage,
        })
      : { warnings: [], blockingChecks: [], hasOpenNotches: false };

  const seating = evaluateSeatingConstruction(params.baseDoc, params.candidateDoc, params.requests);
  const milling = params.scriptError
    ? { twoSidedParts: [] }
    : evaluateMillingSides({
        base: params.baseDoc,
        document: params.candidateDoc,
        parts: params.parts,
        report: params.report,
        requests: params.requests,
      });

  const extraWarnings = [
    ...stability.warnings,
    ...(seating.warning ? [seating.warning] : []),
    ...(milling.warning ? [milling.warning] : []),
  ];
  if (params.report && extraWarnings.length) {
    appendUniqueWarnings(params.report, extraWarnings);
  }

  const extra = [
    seating.check,
    milling.check,
    cutterCheck(params.requests, params.baseDoc, params.candidateDoc, params.bit),
    ...stability.blockingChecks,
  ].filter((item): item is AssistantRequirementCheck => item !== undefined);

  const stabilityBlocked = stability.blockingChecks.length > 0;
  if (!extra.length) return { ...confirmed, stabilityBlocked, hasOpenNotches: stability.hasOpenNotches };
  const checks = [...confirmed.checks, ...extra];
  return {
    ok: confirmed.ok && extra.every(item => item.passed),
    checks,
    stabilityBlocked,
    hasOpenNotches: stability.hasOpenNotches,
  };
}

const isUntitledName = (name: string | undefined): boolean => {
  const trimmed = name?.trim() ?? '';
  return !trimmed || trimmed === 'Untitled' || trimmed === 'Untitled design';
};

function autoTitle(doc: CadDocument): string {
  const folderName = doc.folders?.[0]?.name;
  if (folderName) return folderName;
  const namedPart = doc.parts.find(part => part.extrude !== false && part.name !== 'Part 1');
  if (namedPart) return namedPart.name;
  return !isUntitledName(doc.name) ? doc.name.trim() : 'camNC Design';
}

function autoSummary(doc: CadDocument, report: CadReport, bit?: number): string {
  const activeParts = report.parts.filter(part => part.outline);
  const size = overallAssemblySize(report);
  const sizeText = size ? ` (${size.join(' × ')} mm)` : '';
  const bitText = bit !== undefined && Math.abs(bit - kDefaultCheckBit) >= 1e-3 ? ` Checked with ⌀${bit} mm bit.` : '';
  return `${activeParts.length} part${activeParts.length === 1 ? '' : 's'}${sizeText} in ${autoTitle(doc)}.${bitText}`;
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
      description: 'Read a detailed API section when the supplied core guide is insufficient. Omit section to reread the core reference.',
      inputSchema: {
        section: z.string().optional().describe('Section name: geometry, editing, variables, folders, assembly, joints, reports'),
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
      description: 'Read a worked CAD script example. Names are listed in the guide.',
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
        'Fetch the currently open design from the user’s linked camNC browser tab (requires "Chat link" enabled in camNC) and start an editing session.',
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

      const baseDoc = parseCadDocument(body.document);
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
    'check_design',
    {
      description:
        'Check a candidate against the session base design without applying it. Supply exactly one of source, recipe+parameters, or scriptId (+ expectedHash and patches for repairs).',
      inputSchema: {
        sessionId: z.string().optional().describe('Session ID from an earlier check_design or get_open_design call.'),
        source: z.string().optional(),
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
        requirements: z.record(z.unknown()).optional().describe('Confirmed dimensional/count requirements in mm.'),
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
    },
    async args => {
      try {
        let session: AgentSessionRow;
        if (args.sessionId) {
          const existing = await getAgentSession(env.DB, args.sessionId, userId);
          if (!existing) {
            return textResult('Unknown or expired sessionId. Omit sessionId or call get_open_design to start a new session.', true);
          }
          session = existing;
        } else {
          session = await createAgentSession(env.DB, {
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
        const effectiveBit = args.bit ?? nextState.lastBit;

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
        const checked = await sandbox.check(record.source, structuredClone(session.baseDoc), {
          views: requestedViews.length ? requestedViews : false,
          ...(effectiveBit !== undefined && { bit: effectiveBit }),
          toolpaths: false,
        });

        const requests = nextState.requests ?? [];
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
        await updateAgentSession(env.DB, {
          sessionId: session.id,
          userId,
          state: nextState,
          latestScriptId: record.scriptId,
          latestCandidate: passed
            ? {
                scriptId: record.scriptId,
                hash: record.hash,
                source: record.source,
                document: checked.document,
                parts: checked.parts,
                report: checked.report,
                ...(effectiveBit !== undefined && { bit: effectiveBit }),
              }
            : null,
          latestReport: storedReport,
        });

        const baseInitialReport = session.latestReport ?? emptyReport();
        const compact = checked.scriptError ? undefined : compactCheckReport(storedReport ?? checked.report, baseInitialReport);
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

        const content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: 'image/png' }> = [
          { type: 'text', text: JSON.stringify(payload) },
        ];

        const viewsToRender = !explicitViews && passed ? normalizeAssistantViews(['iso']) : requestedViews;
        if (viewsToRender.length > 0 && checked.parts?.length) {
          const drawings: SandboxDrawing[] = await sandbox.renderViews(checked.document, checked.parts, {
            views: viewsToRender,
          });
          for (const drawing of drawings) {
            const png = drawing.pngBase64 ?? (await rasterize(drawing.svg));
            content.push({ type: 'image', data: png, mimeType: 'image/png' });
          }
        }
        // Attach the 2D flat parts view whenever open edge notches occur (unless views:false) so notch locations are unmistakable.
        if (acceptance.hasOpenNotches && args.views !== false && checked.parts?.length) {
          const activeFlatParts = checked.parts.filter(part => part.outline.length > 0);
          if (activeFlatParts.length > 0) {
            const flatPng = await rasterize(renderCadSvg(activeFlatParts));
            content.push({ type: 'image', data: flatPng, mimeType: 'image/png' });
          }
        }

        return {
          content,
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
        'Read detailed report data on demand. Sections: summary, parts, featureList, assembly, steps, errors, warnings. Filter by part/sketch name or report handle.',
      inputSchema: {
        sessionId: z.string(),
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
    async ({ sessionId, section, part }) => {
      const session = await getAgentSession(env.DB, sessionId, userId);
      if (!session) return textResult('Unknown or expired sessionId.', true);
      if (!session.latestReport) return textResult('No report has been recorded in this session yet.', true);
      return textResult(readAssistantReport(session.latestReport, { section, part }));
    }
  );

  registerAppTool(
    server,
    'finalize_design',
    {
      description:
        'Run the mandatory complete check (including toolpath warnings and costs) on the latest passing candidate, save the draft in camNC, notify open camNC tabs, render the interactive 3D preview widget, and return a clickable Open in camNC URL. Do not search for or embed external reference/product images in your reply.',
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

        const effectiveBit = candidate.bit ?? session.state.lastBit;
        const checkBit = effectiveBit ?? kDefaultCheckBit;
        const expectedSnapshot = JSON.stringify(candidate.document);
        const full = await sandbox.finalize(
          {
            ok: true,
            document: structuredClone(candidate.document),
            parts: candidate.parts ?? [],
            report: candidate.report,
          },
          { bit: checkBit }
        );

        if (JSON.stringify(full.document) !== expectedSnapshot) {
          return textResult('Final verification changed the candidate geometry. Run check_design again.', true);
        }

        if (full.report) {
          appendUniqueWarnings(full.report, [
            ...structuralWarnings(full.report, full.document, full.parts),
            ...fixedSizeWarnings(session.baseDoc, full.document),
          ]);
        }

        const requests = session.state.requests ?? [];
        const acceptance = evaluateAcceptance({
          requirements: session.state.requirements,
          requests,
          baseDoc: session.baseDoc,
          candidateDoc: full.document,
          report: full.report,
          parts: full.parts,
          bit: effectiveBit,
          scriptError: full.scriptError,
          stage: 'complete',
        });

        const passed = full.ok && acceptance.ok;
        const nextSessionState: StoredSessionState = {
          ...session.state,
          consecutiveStabilityFailures: acceptance.stabilityBlocked
            ? (session.state.consecutiveStabilityFailures ?? 0) + 1
            : passed && !full.scriptError
              ? 0
              : (session.state.consecutiveStabilityFailures ?? 0),
        };
        const compactFinalReport = full.report ? compactCadReport(full.document, full.report) : null;
        if (!passed) {
          await updateAgentSession(env.DB, {
            sessionId: session.id,
            userId,
            state: nextSessionState,
            latestScriptId: session.latestScriptId,
            latestCandidate: null,
            latestReport: compactFinalReport,
          });
          return textResult(
            {
              ok: false,
              stage: 'complete',
              sessionId: session.id,
              ...(!full.scriptError && { report: full.report }),
              requirements: { ok: acceptance.ok, checks: acceptance.checks },
              ...(full.scriptError && { scriptError: full.scriptError }),
              next: checkNextStep({
                ok: false,
                report: full.report,
                scriptError: full.scriptError,
                stage: 'complete',
                requirements: acceptance.checks,
                consecutiveStabilityFailures: nextSessionState.consecutiveStabilityFailures,
              }),
            },
            Boolean(full.scriptError)
          );
        }

        await updateAgentSession(env.DB, {
          sessionId: session.id,
          userId,
          state: nextSessionState,
          latestScriptId: session.latestScriptId,
          latestCandidate: candidate,
          latestReport: compactFinalReport,
        });

        const mode: 'new' | 'proposal' = session.targetDocId ? 'proposal' : 'new';
        const resolvedTitle = title?.trim() || autoTitle(full.document);
        let documentToSave = structuredClone(full.document);
        let cleanedReportWarnings = full.report.warnings ?? [];
        if (mode === 'new') {
          const stripped = stripUnusedStarterPart(session.baseDoc, documentToSave, cleanedReportWarnings);
          documentToSave = stripped.document;
          cleanedReportWarnings = stripped.warnings ?? cleanedReportWarnings;
        }
        if (isUntitledName(documentToSave.name)) {
          documentToSave.name = resolvedTitle;
        }
        if (session.targetDocId === null) {
          const previousDoc = await getLatestAgentDraftDocument(env.DB, session.id, userId);
          if (previousDoc) {
            documentToSave = preserveStableIdsByName(previousDoc, documentToSave);
          }
        }

        const resolvedSummary = summary?.trim() || autoSummary(documentToSave, full.report, effectiveBit);
        const customBit = effectiveBit !== undefined && Math.abs(effectiveBit - kDefaultCheckBit) >= 1e-3 ? effectiveBit : undefined;
        const rawFitNotes = cutterFitNotes(requests, session.baseDoc, documentToSave, full.report, effectiveBit);
        const customBitNote = customBit !== undefined ? `Toolpaths and corner reach checked with custom ⌀${customBit} mm bit.` : undefined;
        const fitNotes =
          customBitNote && !rawFitNotes.some(note => note.includes(`⌀${customBit} mm`)) ? [...rawFitNotes, customBitNote] : rawFitNotes;
        const allWarnings: Array<CadReportIssue | { code?: string; message: string }> = [
          ...cleanedReportWarnings,
          ...fitNotes.map(note => ({ code: 'cutter-fit', message: note })),
        ];

        const draft = await upsertAgentDraft(env.DB, {
          userId,
          sessionId: session.id,
          mode,
          targetDocId: session.targetDocId,
          baseRevision: session.targetDocId ? session.baseRevision : null,
          title: resolvedTitle,
          summary: resolvedSummary,
          document: documentToSave,
          scriptSource: candidate.source,
          warnings: allWarnings,
        });

        const baseUrl = env.CAMNC_APP_URL.replace(/\/+$/, '');
        const openUrl = `${baseUrl}/cam/open/${draft.id}`;

        // Notify any connected camNC browser tabs (best-effort; D1 draft remains available via URL/inbox).
        const stub = env.DESIGN_BRIDGE.get(env.DESIGN_BRIDGE.idFromName(userId));
        await stub
          .fetch('https://bridge/internal/notify-draft', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              draft: {
                id: draft.id,
                sessionId: draft.sessionId,
                mode: draft.mode,
                targetDocId: draft.targetDocId,
                baseRevision: draft.baseRevision,
                revisionSeq: draft.revisionSeq,
                title: draft.title,
                summary: draft.summary,
                warnings: draft.warnings,
                status: draft.status,
                createdAt: draft.createdAt,
                updatedAt: draft.updatedAt,
                expiresAt: draft.expiresAt,
                openUrl,
              },
            }),
          })
          .catch(() => {});

        const compactReport = compactFinalReport ?? compactCadReport(full.document, full.report);
        const overallSize = overallAssemblySize(full.report);
        const partSummaries = compactReport.parts
          .filter(part => part.outline)
          .map(part => ({
            name: part.name,
            thickness: part.thickness,
            outline: part.outline?.size,
            cuts: part.cuts.length,
            holes: part.holes,
          }));

        const payload = {
          ok: true,
          stage: 'complete' as const,
          draftId: draft.id,
          sessionId: session.id,
          mode: draft.mode,
          revisionSeq: draft.revisionSeq,
          title: draft.title,
          summary: draft.summary,
          openUrl,
          ...(overallSize && { overallSize }),
          parts: partSummaries,
          warnings: allWarnings,
          ...(fitNotes.length > 0 && { cutterFitNotes: fitNotes }),
          next: `${checkNextStep({
            ok: true,
            report: full.report,
            stage: 'complete',
            requirements: acceptance.checks,
          })} The interactive 3D preview widget already renders the exact CAD model; do not search for or embed external web/reference images.`,
        };

        // Attach compact 3D meshes in structuredContent only so model context tokens stay unchanged.
        const previewFields = await previewStructuredFields(documentToSave, draft.title);

        return {
          content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
          structuredContent: { ...payload, ...previewFields },
        };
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
