import { parseCamncProjectFile, type CadDocument, type CamncProjectFileV1 } from '@wbcnc/cad';
import {
  checkNextStep,
  cutterFitNotes,
  fixedSizeWarnings,
  kDefaultCheckBit,
  stripUnusedStarterPart,
  structuralWarnings,
  type CadSandbox,
} from '@wbcnc/cad-assistant-core';
import { compactCadReport, type CadEditResult, type CadReport, type CadReportIssue } from '@wbcnc/cad-script';
import type { Env } from './env';
import { previewStructuredFields } from './previewTools';
import {
  buildStoredProjectReport,
  evaluateAcceptance,
  hasActionableGeometryWarnings,
  kAutoFinalizeNonBlockingCodes,
  matchBaseStudioOrBlank,
  overallAssemblySize,
  preserveProjectStableIds,
  resolveEffectiveCheckBit,
} from './projectSession';
import { appendUniqueWarnings } from './sandbox';
import { preserveStableIdsByName } from './stableIds';

function remoteFailureNext(baseNext: string, checks: ReadonlyArray<{ passed: boolean; requirement: string }>): string {
  const parts = [
    baseNext.trim(),
    'No draft or 3D preview was saved yet (the widget shows only an error). Fix this in CAD-Script using patches or source and call check_design again before replying to the user.',
  ];
  if (checks.some(c => !c.passed && c.requirement === 'stability:toolpath-missing')) {
    parts.push(
      'To fix unreachable corners without shrinking a user-specified bit: round sharp cutouts or notches with profile.fillet (r >= bit/2 + 0.5), widen narrow slots (> bit + 0.4), or add cornerRelief: { dogbone: "cutter" } on joints.'
    );
  }
  return parts.filter(Boolean).join(' ');
}
import {
  getLatestAgentDraftMeta,
  saveAgentSession,
  saveSessionAndDraft,
  type AgentDraftRecord,
  type AgentSessionRow,
  type StoredCandidate,
  type StoredScriptRecord,
  type StoredSessionState,
} from './store';

export { evaluateAcceptance, hasActionableGeometryWarnings, kAutoFinalizeNonBlockingCodes, overallAssemblySize, resolveEffectiveCheckBit };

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

async function persistDraftAndNotify(params: {
  env: Env;
  userId: string;
  session: Parameters<typeof saveSessionAndDraft>[1]['session'];
  draft: Parameters<typeof saveSessionAndDraft>[1]['draft'];
}): Promise<{ draft: AgentDraftRecord; openUrl: string }> {
  const savedDraft = await saveSessionAndDraft(params.env.DB, {
    session: params.session,
    draft: params.draft,
  });
  const baseUrl = params.env.CAMNC_APP_URL.replace(/\/+$/, '');
  const openUrl = `${baseUrl}/cam/open/${savedDraft.id}`;
  // Notify any connected camNC browser tabs (best-effort; D1 draft remains available via URL/inbox).
  const stub = params.env.DESIGN_BRIDGE.get(params.env.DESIGN_BRIDGE.idFromName(params.userId));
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
  if (params.candidate.project && params.candidate.studios && params.candidate.studios.length > 1) {
    return finalizeProjectAndPersistDraft(params);
  }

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
      next: remoteFailureNext(
        checkNextStep({
          ok: false,
          report: full.report,
          scriptError: full.scriptError,
          stage: 'complete',
          requirements: acceptance.checks,
          consecutiveStabilityFailures: nextSessionState.consecutiveStabilityFailures,
        }),
        acceptance.checks
      ),
    };
    return {
      content: [{ type: 'text', text: JSON.stringify(failPayload) }],
      isError: true,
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
    const prevSingle = parseCamncProjectFile(existingDraft.document).studios[0]!;
    documentToSave = preserveStableIdsByName(prevSingle, documentToSave);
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
  const draftAndNotifyPromise = persistDraftAndNotify({
    env,
    userId,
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

async function finalizeProjectAndPersistDraft(params: {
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
  isNewSession?: boolean;
  fallbackReportOnMismatch?: AgentSessionRow['latestReport'];
}) {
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
  const project = candidate.project!;
  const studios = candidate.studios!;
  const baseProject = session.baseProject ?? parseCamncProjectFile(session.baseDoc);
  const effectiveBit = candidate.bit ?? state.lastBit;
  const checkBit = effectiveBit ?? kDefaultCheckBit;
  const requests = state.requests ?? [];

  const finalizedStudios: Array<{
    id: string;
    name: string;
    baseDoc: CadDocument;
    full: CadEditResult;
    acceptance: ReturnType<typeof evaluateAcceptance>;
  }> = [];

  for (const studio of studios) {
    const baseDoc = matchBaseStudioOrBlank(baseProject, studio.id, studio.name, studio.document);
    const expectedSnapshot = JSON.stringify(studio.document);
    const full = await sandbox.finalize(
      {
        ok: true,
        document: structuredClone(studio.document),
        parts: studio.parts ?? [],
        report: studio.report,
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
        content: [
          {
            type: 'text' as const,
            text: `Final verification changed candidate geometry in studio "${studio.name}". Run check_design again.`,
          },
        ],
        isError: true,
      };
    }

    if (full.report) {
      appendUniqueWarnings(full.report, [
        ...structuralWarnings(full.report, full.document, full.parts),
        ...fixedSizeWarnings(baseDoc, full.document),
      ]);
    }

    const acceptance = evaluateAcceptance({
      requirements: state.requirements,
      requests,
      baseDoc,
      candidateDoc: full.document,
      report: full.report,
      parts: full.parts,
      bit: effectiveBit,
      scriptError: full.scriptError,
      stage: 'complete',
    });

    finalizedStudios.push({ id: studio.id, name: studio.name, baseDoc, full, acceptance });
  }

  const passed = finalizedStudios.every(item => item.full.ok && item.acceptance.ok);
  const anyStabilityBlocked = finalizedStudios.some(item => item.acceptance.stabilityBlocked);
  const anyScriptError = finalizedStudios.some(item => !!item.full.scriptError);
  const nextSessionState: StoredSessionState = {
    ...state,
    consecutiveStabilityFailures: anyStabilityBlocked
      ? (state.consecutiveStabilityFailures ?? 0) + 1
      : passed && !anyScriptError
        ? 0
        : (state.consecutiveStabilityFailures ?? 0),
  };

  const finalProjectReport = buildStoredProjectReport(
    project,
    finalizedStudios.map(item => ({
      id: item.id,
      name: item.name,
      document: item.full.document,
      report: item.full.report,
    }))
  );

  if (!passed) {
    await saveAgentSession(env.DB, {
      session,
      userId,
      state: nextSessionState,
      latestScriptId,
      latestCandidate: null,
      latestReport: finalProjectReport,
      isNewSession,
    });
    const failed = finalizedStudios.find(item => !item.full.ok || !item.acceptance.ok) ?? finalizedStudios[0]!;
    const failPayload = {
      ok: false,
      stage: 'complete' as const,
      kind: 'project' as const,
      sessionId: session.id,
      ...(record && {
        scriptId: record.scriptId,
        hash: record.hash,
      }),
      studios: finalizedStudios.map(item => ({
        id: item.id,
        name: item.name,
        ok: item.full.ok && item.acceptance.ok,
        ...(!item.full.scriptError && { report: item.full.report }),
        requirements: { ok: item.acceptance.ok, checks: item.acceptance.checks },
        ...(item.full.scriptError && { scriptError: item.full.scriptError }),
      })),
      next: remoteFailureNext(
        checkNextStep({
          ok: false,
          report: failed.full.report,
          scriptError: failed.full.scriptError,
          stage: 'complete',
          requirements: failed.acceptance.checks,
          consecutiveStabilityFailures: nextSessionState.consecutiveStabilityFailures,
        }),
        finalizedStudios.flatMap(item => item.acceptance.checks)
      ),
    };
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(failPayload) }],
      isError: true,
    };
  }

  const mode: 'new' | 'proposal' = session.targetDocId ? 'proposal' : 'new';
  const resolvedTitle = title?.trim() || project.name.trim() || 'camNC Project';
  const cleanedDocs: CadDocument[] = [];
  const allWarnings: Array<CadReportIssue | { code?: string; message: string }> = [];
  const fitNotes: string[] = [];

  for (const item of finalizedStudios) {
    let docToSave = structuredClone(item.full.document);
    let studioWarnings = item.full.report.warnings ?? [];
    if (mode === 'new') {
      const stripped = stripUnusedStarterPart(item.baseDoc, docToSave, studioWarnings);
      docToSave = stripped.document;
      studioWarnings = stripped.warnings ?? studioWarnings;
    }
    docToSave.name = item.name;
    cleanedDocs.push(docToSave);
    for (const warning of studioWarnings) {
      allWarnings.push({
        ...warning,
        message: `[${item.name}] ${warning.message}`,
      });
    }
    for (const note of cutterFitNotes(requests, item.baseDoc, docToSave, item.full.report, effectiveBit)) {
      fitNotes.push(`[${item.name}] ${note}`);
    }
  }

  const customBit = effectiveBit !== undefined && Math.abs(effectiveBit - kDefaultCheckBit) >= 1e-3 ? effectiveBit : undefined;
  if (customBit !== undefined) {
    fitNotes.push(`Toolpaths and corner reach checked with custom ⌀${customBit} mm bit.`);
  }
  for (const note of fitNotes) {
    allWarnings.push({ code: 'cutter-fit', message: note });
  }

  let projectToSave: CamncProjectFileV1 = {
    version: 1,
    kind: 'camnc-project',
    name: resolvedTitle,
    studios: cleanedDocs,
    activeStudioId: cleanedDocs.some(doc => doc.id === project.activeStudioId) ? project.activeStudioId : cleanedDocs[0]!.id,
  };

  const existingDraft = isNewSession
    ? null
    : await getLatestAgentDraftMeta(env.DB, session.id, userId, { includeDocument: session.targetDocId === null });
  if (session.targetDocId === null && existingDraft?.document) {
    projectToSave = preserveProjectStableIds(existingDraft.document, projectToSave);
  }

  const totalParts = finalizedStudios.reduce((sum, item) => sum + item.full.report.parts.filter(part => part.outline).length, 0);
  const studioNames = finalizedStudios.map(item => item.name).join(', ');
  const bitText = customBit !== undefined ? ` Checked with ⌀${customBit} mm bit.` : '';
  const resolvedSummary =
    summary?.trim() || `${finalizedStudios.length} Part Studios (${studioNames}), ${totalParts} parts total in ${resolvedTitle}.${bitText}`;

  const preservedProjectReport = buildStoredProjectReport(
    projectToSave,
    finalizedStudios.map((item, index) => {
      const savedDoc = projectToSave.studios[index]!;
      return {
        id: savedDoc.id,
        name: savedDoc.name,
        document: savedDoc,
        report: item.full.report,
      };
    })
  );

  const activeSavedDoc = projectToSave.studios.find(studio => studio.id === projectToSave.activeStudioId) ?? projectToSave.studios[0]!;
  const activeFinalized =
    finalizedStudios.find((_, index) => projectToSave.studios[index]?.id === activeSavedDoc.id) ?? finalizedStudios[0]!;
  const preservedCandidate: StoredCandidate = {
    ...candidate,
    document: activeSavedDoc,
    report: activeFinalized.full.report,
    parts: activeFinalized.full.parts ?? candidate.parts,
    project: projectToSave,
    studios: finalizedStudios.map((item, index) => {
      const savedDoc = projectToSave.studios[index]!;
      return {
        id: savedDoc.id,
        name: savedDoc.name,
        document: savedDoc,
        parts: item.full.parts ?? candidate.studios?.[index]?.parts ?? [],
        report: item.full.report,
      };
    }),
  };

  const studioSizes: Record<string, [number, number, number]> = {};
  const studioSummaries = finalizedStudios.map((item, index) => {
    const savedDoc = projectToSave.studios[index]!;
    const size = overallAssemblySize(item.full.report);
    if (size) studioSizes[savedDoc.id] = size;
    const compact = compactCadReport(savedDoc, item.full.report);
    return {
      id: savedDoc.id,
      name: savedDoc.name,
      ...(size && { overallSize: size }),
      parts: compact.parts
        .filter(part => part.outline)
        .map(part => ({
          name: part.name,
          thickness: part.thickness,
          outline: part.outline?.size,
          cuts: part.cuts.length,
          holes: part.holes,
        })),
    };
  });

  const activeStudioSummary = studioSummaries.find(s => s.id === projectToSave.activeStudioId) ?? studioSummaries[0]!;

  const draftAndNotifyPromise = persistDraftAndNotify({
    env,
    userId,
    session: {
      session,
      userId,
      state: nextSessionState,
      latestScriptId,
      latestCandidate: preservedCandidate,
      latestReport: preservedProjectReport,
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
      document: projectToSave,
      scriptSource: candidate.source,
      warnings: allWarnings,
      existingDraft,
    },
  });

  const previewPromise = previewStructuredFields(projectToSave, resolvedTitle, { studioSizes });
  const [{ draft, openUrl }, previewFields] = await Promise.all([draftAndNotifyPromise, previewPromise]);

  const payload = {
    ok: true,
    stage: 'complete' as const,
    kind: 'project' as const,
    draftId: draft.id,
    sessionId: session.id,
    ...(record && {
      scriptId: record.scriptId,
      hash: record.hash,
    }),
    mode: draft.mode,
    revisionSeq: draft.revisionSeq,
    title: draft.title,
    summary: draft.summary,
    openUrl,
    activeStudioId: projectToSave.activeStudioId,
    studios: studioSummaries,
    ...(activeStudioSummary.overallSize && { overallSize: activeStudioSummary.overallSize }),
    parts: activeStudioSummary.parts,
    ...(compactGeometryReport !== undefined && { report: compactGeometryReport }),
    warnings: allWarnings,
    ...(fitNotes.length > 0 && { cutterFitNotes: fitNotes }),
    next: `Multi-studio project complete across ${finalizedStudios.length} Part Studios (${studioNames}). ALREADY FINALIZED AND SAVED (draftId: ${draft.id}, openUrl: ${openUrl}). The interactive tabbed 3D preview widget is already rendered for the user. STOP calling tools and reply now with your proposal summary, verified dimensions per Part Studio, chosen defaults, warnings, and clickable Open in camNC link.`,
  };

  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }, ...(extraImages ?? [])],
    structuredContent: { ...payload, ...previewFields },
  };
}
