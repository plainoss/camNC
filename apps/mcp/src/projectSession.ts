import {
  createCadDocument,
  createCadPart,
  parseCamncProjectFile,
  type CadDocument,
  type CamncProjectFileV1,
  type EvaluatedCadPart,
} from '@wbcnc/cad';
import {
  checkAssistantRequirements,
  compactCheckReport,
  cutterCheck,
  evaluateDesignStability,
  evaluateMillingSides,
  evaluateSeatingConstruction,
  evaluatedCutterMm,
  kDefaultCheckBit,
  kInformationalWarningCodes,
  readAssistantReport,
  requestedCutter,
  requestedThinStock,
  type AssistantRequirementCheck,
  type AssistantRequirements,
} from '@wbcnc/cad-assistant-core';
import { compactCadReport, type CadProjectEditResult, type CadReport } from '@wbcnc/cad-script';
import { readUserAppSettings } from './appSettings';
import { appendUniqueWarnings } from './sandbox';
import { preserveStableIdsByName } from './stableIds';
import type { StoredCandidate, StoredDesignReport, StoredProjectReport, StoredScriptRecord } from './store';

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
  if (bodies.length) {
    return [0, 1, 2].map(axis => {
      const min = Math.min(...bodies.map(body => body.at[axis]!));
      const max = Math.max(...bodies.map(body => body.at[axis]! + body.size[axis]!));
      return Math.round((max - min) * 100) / 100;
    }) as [number, number, number];
  }
  const activeParts = (report.parts ?? []).filter(part => part.outline);
  if (activeParts.length === 1) {
    const single = activeParts[0]!;
    if (Array.isArray(single.outline?.size) && single.outline.size.length >= 2) {
      const dims = [single.outline.size[0], single.outline.size[1], single.thickness];
      if (dims.every(v => typeof v === 'number' && Number.isFinite(v) && v > 0)) {
        return dims.map(v => Math.round(v * 100) / 100) as [number, number, number];
      }
    }
  }
  return undefined;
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

export function isStoredProjectReport(report: StoredDesignReport | null | undefined): report is StoredProjectReport {
  return typeof report === 'object' && report !== null && 'kind' in report && report.kind === 'project-report';
}

export function buildStoredProjectReport(
  project: CamncProjectFileV1,
  studios: ReadonlyArray<{ id: string; name: string; document: CadDocument; report: CadReport }>
): StoredProjectReport {
  return {
    kind: 'project-report',
    name: project.name,
    activeStudioId: project.activeStudioId ?? studios[0]?.id ?? '',
    studios: studios.map(studio => ({
      id: studio.id,
      name: studio.name,
      report: compactCadReport(studio.document, studio.report),
    })),
  };
}

export function readProjectAssistantReport(
  report: StoredProjectReport,
  options: { studio?: string; section?: string; part?: string } = {}
): unknown {
  if (options.studio?.trim()) {
    const query = options.studio.trim();
    const lower = query.toLowerCase();
    const matched = report.studios.find(s => s.id === query) ?? report.studios.find(s => s.name.trim().toLowerCase() === lower);
    if (!matched) {
      return {
        error: `Unknown Part Studio "${query}". Available: ${report.studios.map(s => s.name).join(', ')}.`,
      };
    }
    return {
      studio: matched.name,
      data: readAssistantReport(matched.report, { section: options.section, part: options.part }),
    };
  }

  if (options.part?.trim()) {
    for (const studio of report.studios) {
      const res = readAssistantReport(studio.report, { section: options.section, part: options.part }) as { error?: string };
      if (res && !res.error) {
        return { studio: studio.name, ...(typeof res === 'object' ? res : { data: res }) };
      }
    }
    return { error: `No part or sketch matching "${options.part}" in any Part Studio.` };
  }

  const section = options.section?.trim() || 'summary';
  return {
    kind: 'project-report',
    name: report.name,
    activeStudioId: report.activeStudioId,
    studios: report.studios.map(studio => ({
      id: studio.id,
      name: studio.name,
      data: readAssistantReport(studio.report, { section }),
    })),
  };
}

export function matchBaseStudioOrBlank(
  baseProject: CamncProjectFileV1,
  studioId: string,
  studioName: string,
  candidateDoc: CadDocument
): CadDocument {
  const matched =
    baseProject.studios.find(s => s.id === studioId) ??
    baseProject.studios.find(s => s.name.trim().toLowerCase() === studioName.trim().toLowerCase());
  if (matched) return matched;

  const blank = createCadDocument(studioName);
  blank.id = candidateDoc.id;
  const starter = candidateDoc.parts.find(part => part.name === 'Part 1');
  const blankPart = createCadPart('Part 1');
  if (starter) {
    blankPart.id = starter.id;
    blankPart.sketch.id = starter.sketch.id;
  }
  blank.parts.push(blankPart);
  return blank;
}

export function preserveProjectStableIds(
  previous: CadDocument | CamncProjectFileV1 | null | undefined,
  next: CamncProjectFileV1
): CamncProjectFileV1 {
  if (!previous) return next;
  let prevProject: CamncProjectFileV1;
  try {
    prevProject = parseCamncProjectFile(previous);
  } catch {
    return next;
  }

  const reservedIds = new Set(next.studios.map(studio => studio.id));
  const usedPrevIds = new Set<string>();
  const oldToNewId = new Map<string, string>();
  const matchedEntries: Array<
    { prev: CadDocument; remapped: CadDocument; origId: string } | { prev: null; remapped: CadDocument; origId: string }
  > = next.studios.map(nextStudio => ({ prev: null, remapped: nextStudio, origId: nextStudio.id }));

  // Pass 1: exact studio ID matches first so name matching cannot collide with an existing studio's ID.
  for (let i = 0; i < next.studios.length; i++) {
    const nextStudio = next.studios[i]!;
    const byId = prevProject.studios.find(prev => !usedPrevIds.has(prev.id) && prev.id === nextStudio.id);
    if (!byId) continue;
    usedPrevIds.add(byId.id);
    const remapped = preserveStableIdsByName(byId, nextStudio);
    remapped.id = byId.id;
    matchedEntries[i] = { prev: byId, remapped, origId: nextStudio.id };
  }

  // Pass 2: match remaining studios by case-insensitive trimmed name when their old ID isn't reserved elsewhere.
  for (let i = 0; i < next.studios.length; i++) {
    if (matchedEntries[i]!.prev) continue;
    const nextStudio = next.studios[i]!;
    const lower = nextStudio.name.trim().toLowerCase();
    const byName = prevProject.studios.find(prev => !usedPrevIds.has(prev.id) && prev.name.trim().toLowerCase() === lower);
    if (!byName) continue;
    usedPrevIds.add(byName.id);
    const remapped = preserveStableIdsByName(byName, nextStudio);
    if (!reservedIds.has(byName.id)) {
      reservedIds.add(byName.id);
      remapped.id = byName.id;
    }
    matchedEntries[i] = { prev: byName, remapped, origId: nextStudio.id };
  }

  const studios = matchedEntries.map(entry => {
    oldToNewId.set(entry.origId, entry.remapped.id);
    return entry.remapped;
  });

  const mappedActive = next.activeStudioId ? (oldToNewId.get(next.activeStudioId) ?? next.activeStudioId) : undefined;
  const activeStudioId = studios.some(s => s.id === mappedActive) ? mappedActive : studios[0]!.id;
  return {
    ...next,
    studios,
    activeStudioId,
  };
}

export async function evaluateProjectCheck(params: {
  checkedProject: CadProjectEditResult;
  baseProject: CamncProjectFileV1;
  requests: readonly string[];
  requirements?: AssistantRequirements;
  explicitBit?: number;
  lastBit?: number;
  db: D1Database;
  userId: string;
  record: StoredScriptRecord;
  previousReport?: StoredDesignReport | null;
}) {
  const { checkedProject, baseProject, requests, requirements, explicitBit, lastBit, db, userId, record, previousReport } = params;

  let effectiveBit = explicitBit ?? lastBit ?? requestedCutter(requests);
  if (effectiveBit === undefined && !checkedProject.scriptError) {
    const resolvedBits: number[] = [];
    for (const studio of checkedProject.studios) {
      const baseStudio = matchBaseStudioOrBlank(baseProject, studio.id, studio.name, studio.result.document);
      const resolved = await resolveEffectiveCheckBit({
        explicitBit,
        lastBit,
        requests,
        baseDoc: baseStudio,
        candidateDoc: studio.result.document,
        parts: studio.result.parts ?? [],
        db,
        userId,
      });
      if (resolved !== undefined) resolvedBits.push(resolved);
    }
    if (resolvedBits.length > 0) {
      effectiveBit = Math.min(...resolvedBits);
    }
  }

  const studioAcceptances = checkedProject.studios.map(studio => {
    const baseStudio = matchBaseStudioOrBlank(baseProject, studio.id, studio.name, studio.result.document);
    const acceptance = evaluateAcceptance({
      requirements,
      requests,
      baseDoc: baseStudio,
      candidateDoc: studio.result.document,
      report: studio.result.report,
      parts: studio.result.parts,
      bit: effectiveBit,
      scriptError: studio.result.scriptError ?? checkedProject.scriptError,
      stage: 'geometry-only',
    });
    return { id: studio.id, name: studio.name, ...acceptance };
  });

  const passed =
    checkedProject.ok && !checkedProject.scriptError && checkedProject.studios.length > 0 && studioAcceptances.every(item => item.ok);
  const stabilityBlocked = studioAcceptances.some(item => item.stabilityBlocked);
  const hasOpenNotches = studioAcceptances.some(item => item.hasOpenNotches);
  const hasActionable = checkedProject.studios.some(studio => hasActionableGeometryWarnings(studio.result.report));

  const storedReport =
    checkedProject.studios.length > 0
      ? buildStoredProjectReport(
          checkedProject.project,
          checkedProject.studios.map(studio => ({
            id: studio.id,
            name: studio.name,
            document: studio.result.document,
            report: studio.result.report,
          }))
        )
      : null;

  const prevStudiosReport = isStoredProjectReport(previousReport) ? previousReport.studios : [];
  const compactStudios = checkedProject.studios.map((studio, index) => {
    const prevStudioReport = prevStudiosReport.find(s => s.id === studio.id)?.report ?? prevStudiosReport[index]?.report ?? null;
    const compact = studio.result.report
      ? compactCheckReport(
          compactCadReport(studio.result.document, studio.result.report),
          prevStudioReport ?? { ok: true, parts: [], errors: [], warnings: [] }
        )
      : undefined;
    const acc = studioAcceptances[index]!;
    return {
      id: studio.id,
      name: studio.name,
      ok: studio.result.ok && acc.ok,
      overallSize: overallAssemblySize(studio.result.report),
      report: compact,
      ...(acc.checks.length > 0 && { requirements: { ok: acc.ok, checks: acc.checks } }),
    };
  });

  const activeStudio = checkedProject.studios.find(s => s.id === checkedProject.project.activeStudioId) ?? checkedProject.studios[0];
  const candidateRecord: StoredCandidate | null =
    passed && activeStudio
      ? {
          scriptId: record.scriptId,
          hash: record.hash,
          source: record.source,
          document: activeStudio.result.document,
          parts: activeStudio.result.parts ?? [],
          report: activeStudio.result.report,
          project: checkedProject.project,
          studios: checkedProject.studios.map(studio => ({
            id: studio.id,
            name: studio.name,
            document: studio.result.document,
            parts: studio.result.parts ?? [],
            report: studio.result.report,
          })),
          ...(effectiveBit !== undefined && { bit: effectiveBit }),
        }
      : null;

  return {
    passed,
    effectiveBit,
    hasActionableWarnings: hasActionable,
    stabilityBlocked,
    hasOpenNotches,
    studioAcceptances,
    compactStudios,
    storedReport,
    candidateRecord,
  };
}
