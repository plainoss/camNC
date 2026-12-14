import type { CadDocument, EvaluatedCadPart } from '@wbcnc/cad';
import {
  checkAssistantRequirements,
  checkNextStep,
  cutterCheck,
  cutterFitNotes,
  evaluateDesignStability,
  evaluateMillingSides,
  evaluateSeatingConstruction,
  evaluatedCutterMm,
  fixedSizeWarnings,
  kDefaultCheckBit,
  kInformationalWarningCodes,
  requestedCutter,
  requestedThinStock,
  stripUnusedStarterPart,
  structuralWarnings,
  type AssistantRequirementCheck,
  type AssistantRequirements,
  type CadSandbox,
} from '@wbcnc/cad-assistant-core';
import { compactCadReport, type CadReport, type CadReportIssue } from '@wbcnc/cad-script';
import { readUserAppSettings } from './appSettings';
import type { Env } from './env';
import { previewStructuredFields } from './previewTools';
import { appendUniqueWarnings } from './sandbox';
import { preserveStableIdsByName } from './stableIds';
import {
  getLatestAgentDraftMeta,
  saveAgentSession,
  saveSessionAndDraft,
  type AgentSessionRow,
  type StoredCandidate,
  type StoredScriptRecord,
  type StoredSessionState,
} from './store';

/**
 * Warnings that do not block auto-finalizing inside `check_design`.
 * Genuine geometry/workflow warnings (e.g. `thin-joint-cheek`, `unmachined-solid-cut`, `demo-warn`)
 * stay at `stage: 'geometry-only'` so the caller can inspect or explicitly call `finalize_design`.
 * Advisory stability/closure notes (`may-tip` for tall/wall-mounted racks, `close-straight`) still appear
 * in `warnings` without stalling Turn-1 auto-finalize.
 */
export const kAutoFinalizeNonBlockingCodes: ReadonlySet<string> = new Set([
  ...kInformationalWarningCodes,
  'fixed-thickness',
  'fixed-offset',
  'fixed-board-size',
  'fixed-clearance',
  'fixed-bit',
  'bit-downgrade',
  'may-tip',
  'close-straight',
]);

export function hasActionableGeometryWarnings(report: CadReport | undefined): boolean {
  return (report?.warnings ?? []).some(warning => !kAutoFinalizeNonBlockingCodes.has(warning.code));
}

export function overallAssemblySize(report: CadReport): [number, number, number] | undefined {
  const bodies = report.assembly?.parts ?? [];
  if (!bodies.length) return undefined;
  return [0, 1, 2].map(axis => {
    const min = Math.min(...bodies.map(body => body.at[axis]!));
    const max = Math.max(...bodies.map(body => body.at[axis]! + body.size[axis]!));
    return Math.round((max - min) * 100) / 100;
  }) as [number, number, number];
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
  return `${activeParts.length} ${activeParts.length === 1 ? 'part' : 'parts'}${sizeText} in ${autoTitle(doc)}.${bitText}`;
}

export function evaluateAcceptance(params: {
  requirements?: AssistantRequirements;
  requests: readonly string[];
  baseDoc: CadDocument;
  candidateDoc: CadDocument;
  report?: CadReport;
  parts?: readonly EvaluatedCadPart[];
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

/**
 * Resolves the CAM check bit diameter for a candidate when none was explicitly supplied:
 * explicit `bit` / `lastBit` -> cutter named in `requestText` -> candidate's `cutter` variable ->
 * largest flat bit from user's synced settings that fits thin stock (<= 3.175 mm).
 */
export async function resolveEffectiveCheckBit(params: {
  explicitBit?: number;
  lastBit?: number;
  requests: readonly string[];
  baseDoc?: CadDocument;
  candidateDoc: CadDocument;
  parts: readonly EvaluatedCadPart[];
  db: D1Database;
  userId: string;
}): Promise<number | undefined> {
  const direct = params.explicitBit ?? params.lastBit ?? requestedCutter(params.requests);
  if (direct !== undefined) return direct;

  const declared = evaluatedCutterMm(params.candidateDoc);
  if (declared !== undefined && declared >= 0.5 && declared <= 25 && Math.abs(declared - kDefaultCheckBit) >= 1e-3) {
    return Math.round(declared * 1000) / 1000;
  }

  const nonStarterParts = params.parts.filter(p => p.outline.length > 0 && p.name !== 'Part 1');
  const activeParts = nonStarterParts.length > 0 ? nonStarterParts : params.parts.filter(p => p.outline.length > 0);
  const baseNonStarterParts = params.baseDoc?.parts.filter(p => p.name !== 'Part 1') ?? [];
  let scopedParts = activeParts;
  if (baseNonStarterParts.length > 0) {
    const baseById = new Map(baseNonStarterParts.map(p => [p.id, JSON.stringify(p)]));
    const candidateById = new Map(params.candidateDoc.parts.map(p => [p.id, p]));
    const touched = activeParts.filter(p => {
      const docPart = candidateById.get(p.partId);
      return !docPart || baseById.get(docPart.id) !== JSON.stringify(docPart);
    });
    if (touched.length > 0) {
      scopedParts = touched;
    } else if (requestedThinStock(params.requests) === undefined) {
      return undefined;
    }
  }
  const thicknesses = scopedParts.map(p => p.thickness).filter(t => Number.isFinite(t) && t > 0);
  if (!thicknesses.length) return undefined;

  const minThickness = Math.min(...thicknesses);
  if (minThickness > kDefaultCheckBit) return undefined;

  try {
    const settings = await readUserAppSettings(params.db, params.userId);
    const flatBits = [...settings.bits, ...settings.builtInBits]
      .filter(b => b.shape !== 'ball' && b.diameter >= 0.5 && b.diameter <= minThickness + 1e-6)
      .sort((a, b) => b.diameter - a.diameter);
    if (flatBits[0]) return flatBits[0].diameter;
  } catch {
    // Settings lookup is best-effort; fall back to half-mm thin-stock sizing below.
  }

  const fallback = Math.max(0.5, Math.floor(minThickness * 2) / 2);
  return fallback < kDefaultCheckBit ? fallback : undefined;
}

export async function finalizeAndPersistDraft(params: {
  env: Env;
  userId: string;
  session: AgentSessionRow;
  state: StoredSessionState;
  latestScriptId: string | null;
  candidate: StoredCandidate;
  sandbox: CadSandbox;
  title?: string;
  summary?: string;
  record?: StoredScriptRecord;
  compactGeometryReport?: unknown;
  extraImages?: Array<{ type: 'image'; data: string; mimeType: 'image/png' }>;
  /** True when the session was freshly created during this same check_design call (no prior draft exists). */
  isNewSession?: boolean;
  /** Latest geometry report to persist (without candidate) if final geometry diverges during auto-finalize. */
  fallbackReportOnMismatch?: AgentSessionRow['latestReport'];
}): Promise<{
  content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: 'image/png' }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}> {
  const {
    env,
    userId,
    session,
    state,
    latestScriptId,
    candidate,
    sandbox,
    title,
    summary,
    record,
    compactGeometryReport,
    extraImages,
    isNewSession = false,
    fallbackReportOnMismatch,
  } = params;
  const effectiveBit = candidate.bit ?? state.lastBit;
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
    if (fallbackReportOnMismatch !== undefined) {
      await saveAgentSession(env.DB, {
        session,
        userId,
        state,
        latestScriptId,
        latestCandidate: null,
        latestReport: fallbackReportOnMismatch,
        isNewSession,
      }).catch(() => {});
    }
    return {
      content: [{ type: 'text', text: 'Final verification changed the candidate geometry. Run check_design again.' }],
      isError: true,
    };
  }

  if (full.report) {
    appendUniqueWarnings(full.report, [
      ...structuralWarnings(full.report, full.document, full.parts),
      ...fixedSizeWarnings(session.baseDoc, full.document),
    ]);
  }

  const requests = state.requests ?? [];
  const acceptance = evaluateAcceptance({
    requirements: state.requirements,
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
    ...state,
    consecutiveStabilityFailures: acceptance.stabilityBlocked
      ? (state.consecutiveStabilityFailures ?? 0) + 1
      : passed && !full.scriptError
        ? 0
        : (state.consecutiveStabilityFailures ?? 0),
  };
  const compactFinalReport = full.report ? compactCadReport(full.document, full.report) : null;

  if (!passed) {
    await saveAgentSession(env.DB, {
      session,
      userId,
      state: nextSessionState,
      latestScriptId,
      latestCandidate: null,
      latestReport: compactFinalReport,
      isNewSession,
    });
    const failPayload = {
      ok: false,
      stage: 'complete' as const,
      sessionId: session.id,
      ...(record && {
        scriptId: record.scriptId,
        hash: record.hash,
        ...(record.recipe && { recipe: record.recipe, parameters: record.parameters }),
      }),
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
    };
    return {
      content: [{ type: 'text', text: JSON.stringify(failPayload) }, ...(extraImages ?? [])],
      ...(full.scriptError && { isError: true }),
    };
  }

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
  const existingDraft = isNewSession
    ? null
    : await getLatestAgentDraftMeta(env.DB, session.id, userId, { includeDocument: session.targetDocId === null });
  if (session.targetDocId === null && existingDraft?.document) {
    documentToSave = preserveStableIdsByName(existingDraft.document, documentToSave);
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

  // Atomically persist session + draft in one D1 batch, then notify open tabs, concurrently with 3D preview meshing.
  const draftAndNotifyPromise = saveSessionAndDraft(env.DB, {
    session: {
      session,
      userId,
      state: nextSessionState,
      latestScriptId,
      latestCandidate: candidate,
      latestReport: compactFinalReport,
      isNewSession,
    },
    draft: {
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
      existingDraft,
    },
  }).then(async savedDraft => {
    const baseUrl = env.CAMNC_APP_URL.replace(/\/+$/, '');
    const openUrl = `${baseUrl}/cam/open/${savedDraft.id}`;
    // Notify any connected camNC browser tabs (best-effort; D1 draft remains available via URL/inbox).
    const stub = env.DESIGN_BRIDGE.get(env.DESIGN_BRIDGE.idFromName(userId));
    await stub
      .fetch('https://bridge/internal/notify-draft', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          draft: {
            id: savedDraft.id,
            sessionId: savedDraft.sessionId,
            mode: savedDraft.mode,
            targetDocId: savedDraft.targetDocId,
            baseRevision: savedDraft.baseRevision,
            revisionSeq: savedDraft.revisionSeq,
            title: savedDraft.title,
            summary: savedDraft.summary,
            warnings: savedDraft.warnings,
            status: savedDraft.status,
            createdAt: savedDraft.createdAt,
            updatedAt: savedDraft.updatedAt,
            expiresAt: savedDraft.expiresAt,
            openUrl,
          },
        }),
      })
      .catch(() => {});
    return { draft: savedDraft, openUrl };
  });

  // Attach compact 3D meshes in structuredContent only so model context tokens stay unchanged.
  const previewPromise = previewStructuredFields(documentToSave, resolvedTitle);

  const [{ draft, openUrl }, previewFields] = await Promise.all([draftAndNotifyPromise, previewPromise]);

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
    ...(record && {
      scriptId: record.scriptId,
      hash: record.hash,
      ...(record.recipe && { recipe: record.recipe, parameters: record.parameters }),
    }),
    mode: draft.mode,
    revisionSeq: draft.revisionSeq,
    title: draft.title,
    summary: draft.summary,
    openUrl,
    ...(overallSize && { overallSize }),
    parts: partSummaries,
    ...(compactGeometryReport !== undefined && { report: compactGeometryReport }),
    warnings: allWarnings,
    ...(fitNotes.length > 0 && { cutterFitNotes: fitNotes }),
    next: `${checkNextStep({
      ok: true,
      report: full.report,
      stage: 'complete',
      requirements: acceptance.checks,
    })} ALREADY FINALIZED AND SAVED (draftId: ${draft.id}, openUrl: ${openUrl}). The interactive 3D preview widget is already rendered for the user. STOP calling tools and reply now with your proposal summary, verified dimensions, chosen defaults, warnings, and clickable Open in camNC link.`,
  };

  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }, ...(extraImages ?? [])],
    structuredContent: { ...payload, ...previewFields },
  };
}
