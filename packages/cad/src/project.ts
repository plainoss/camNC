import { newCadId } from './document';
import { parseCadDocument } from './parseCadDocument';
import { applyCadDocumentIdRemap, collectCadDocumentIds } from './remapIds';
import type { CadDocument } from './types';

export interface CamncProjectFileV1 {
  version: 1;
  kind: 'camnc-project';
  name: string;
  studios: CadDocument[];
  activeStudioId?: string;
}

export function isCamncProjectFile(raw: unknown): raw is CamncProjectFileV1 {
  return (
    typeof raw === 'object' &&
    raw !== null &&
    (raw as { kind?: unknown }).kind === 'camnc-project' &&
    (raw as { version?: unknown }).version === 1 &&
    Array.isArray((raw as { studios?: unknown }).studios)
  );
}

/**
 * Parses either a v1 `camnc-project` multi-studio envelope or a legacy single `CadDocument`,
 * validating every studio and ensuring a valid `activeStudioId`.
 */
export function parseCamncProjectFile(raw: unknown): CamncProjectFileV1 {
  if (isCamncProjectFile(raw)) {
    if (raw.studios.length === 0) {
      throw new Error('Project file must contain at least one Part Studio.');
    }
    const studios = raw.studios.map(studio => parseCadDocument(studio));
    const seen = new Set<string>();
    const dedupedStudios = studios.map(studio => {
      if (!seen.has(studio.id)) {
        seen.add(studio.id);
        return studio;
      }
      const cloned = cloneCadDocumentWithFreshIds(studio);
      seen.add(cloned.id);
      return cloned;
    });
    const activeStudioId = dedupedStudios.some(s => s.id === raw.activeStudioId) ? raw.activeStudioId : dedupedStudios[0]!.id;
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : dedupedStudios[0]!.name || 'Untitled project';
    return { version: 1, kind: 'camnc-project', name, studios: dedupedStudios, activeStudioId };
  }

  const single = parseCadDocument(raw);
  return {
    version: 1,
    kind: 'camnc-project',
    name: single.name || 'Untitled design',
    studios: [single],
    activeStudioId: single.id,
  };
}

export function serializeCamncProjectFile(project: {
  name: string;
  studios: readonly CadDocument[];
  activeStudioId?: string;
}): CamncProjectFileV1 {
  if (project.studios.length === 0) {
    throw new Error('Project must contain at least one Part Studio.');
  }
  const studios = project.studios.map(s => structuredClone(s));
  const activeStudioId = studios.some(s => s.id === project.activeStudioId) ? project.activeStudioId : studios[0]!.id;
  return {
    version: 1,
    kind: 'camnc-project',
    name: project.name.trim() || studios[0]!.name || 'Untitled project',
    studios,
    activeStudioId,
  };
}

/**
 * Deep-clones a `CadDocument` with fresh UUIDs for every document, part, sketch, entity, constraint,
 * variable, feature, copy, pattern, cut, folder, plane, mate connector, and construction plan ID.
 * Guarantees zero ID collisions when duplicating or importing a Part Studio into an existing project.
 */
export function cloneCadDocumentWithFreshIds(doc: CadDocument, name?: string): CadDocument {
  const existingIds = collectCadDocumentIds(doc);
  const map = new Map<string, string>();

  // Assign sketches, patterns, and splines first so derived `:origin`, `:<slot>`, and `:handle:*` IDs keep canonical structure.
  const sketchIds = new Set<string>();
  const patternIds = new Set<string>();
  const splineIds = new Set<string>();
  for (const part of doc.parts) {
    sketchIds.add(part.sketch.id);
    if (part.pattern) patternIds.add(part.pattern.id);
    for (const e of part.sketch.entities) {
      if (e.type === 'spline') splineIds.add(e.id);
    }
    for (const feature of part.features ?? []) {
      if (feature.type === 'sketch') {
        sketchIds.add(feature.sketch.id);
        for (const e of feature.sketch.entities) {
          if (e.type === 'spline') splineIds.add(e.id);
        }
      }
    }
  }
  for (const id of existingIds) {
    if (sketchIds.has(id) || patternIds.has(id) || splineIds.has(id)) {
      map.set(id, newCadId());
    }
  }
  for (const id of existingIds) {
    if (map.has(id)) continue;
    if (id.endsWith(':origin')) {
      const ownerSketchId = id.slice(0, -':origin'.length);
      const nextSketchId = map.get(ownerSketchId);
      if (nextSketchId) {
        map.set(id, `${nextSketchId}:origin`);
        continue;
      }
    }
    const handleMatch = /^(.+):handle:(start|end)$/.exec(id);
    if (handleMatch) {
      const nextSplineId = map.get(handleMatch[1]!);
      if (nextSplineId) {
        map.set(id, `${nextSplineId}:handle:${handleMatch[2]!}`);
        continue;
      }
    }
    const colonIdx = id.indexOf(':');
    if (colonIdx > 0) {
      const prefix = id.slice(0, colonIdx);
      const suffix = id.slice(colonIdx + 1);
      const nextPatternId = patternIds.has(prefix) ? map.get(prefix) : undefined;
      if (nextPatternId && /^\d+$/.test(suffix)) {
        map.set(id, `${nextPatternId}:${suffix}`);
        continue;
      }
    }
    map.set(id, newCadId());
  }

  const cloned = applyCadDocumentIdRemap(doc, {
    remap(id: string): string {
      return map.get(id) ?? id;
    },
  });
  if (name !== undefined && name.trim()) {
    cloned.name = name.trim();
  }
  return parseCadDocument(cloned);
}
