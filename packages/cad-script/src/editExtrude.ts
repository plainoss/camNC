import {
  CAD_CHORD_TOLERANCE,
  addsRegionsTo,
  cadFaceSketches,
  cadSketchRegions,
  copyFaceOperationProblem,
  createCadPart,
  drawnOnReframe,
  evaluateCadDocument,
  newCadId,
  newExtrudeOf,
  newExtrudeOnFace,
  partIsBuiltOn,
  pointInPolygon,
  polygonArea,
  resolveDrawnPlacements,
  resolveExtrudeSteps,
  sketchRegions,
  type CadDocument,
  type CadDrawnOn,
  type CadPart,
  type CadPoint,
  type CadSketch,
} from '@wbcnc/cad';
import { fail } from './editExisting';
import type { CadExtrudeOptions, CadPartFace, CadRegionRef, Len, PartEdit, PartExtrudeOptions } from './editTypes';
import { cloneAndReframeSketch, mirrorLoop, polygonSketchFromLoops } from './reframeSketch';
import { regionPointInside } from './regionPoint';

export interface ExtrudeContext {
  get(): CadDocument;
  set(document: CadDocument): void;
  findPart(nameOrId: string): CadPart;
  existingPartNames?(): readonly string[];
  measure(value: Len, what: string, unit?: 'mm' | 'scalar' | 'deg'): number;
  solveForQuery(): void;
  insertPart?(part: CadPart): void;
  partEdit(partId: string): PartEdit;
}

function nextUniquePartName(document: CadDocument, base: string): string {
  if (!document.parts.some(part => part.name === base)) return base;
  let index = 2;
  while (document.parts.some(part => part.name === `${base} ${index}`)) index++;
  return `${base} ${index}`;
}

function resolveAddToTarget(ctx: ExtrudeContext, addTo: PartEdit | string, selfId?: string): CadPart {
  const target = ctx.findPart(typeof addTo === 'string' ? addTo : addTo.id);
  if (selfId && target.id === selfId) fail(`${target.name} can't be added to itself.`);
  if (target.extrude === false) fail(`Cannot add to ${target.name} because it isn't extruded yet.`);
  if (target.suppressed) fail(`Cannot add to ${target.name} because it is suppressed.`);
  if (target.addTo !== undefined)
    fail(`Cannot add to ${target.name} because it is already added to another part; add to the host part instead.`);
  if (target.remove) fail(`Cannot add to ${target.name} because it is a remove step, not a solid part.`);
  return target;
}

function finalizeExtrudeDocument(ctx: ExtrudeContext, next: CadDocument): void {
  const resolved = resolveExtrudeSteps(next);
  const placed = resolved.parts.some(part => part.drawnOn)
    ? resolveDrawnPlacements(resolved, evaluateCadDocument(resolved).parts).document
    : resolved;
  ctx.set(placed);
}

/** Extrudes an unextruded sketch (`extrude: false -> true`) or updates an existing part's extrude settings. */
export function extrudeExistingPart(ctx: ExtrudeContext, partId: string, options: PartExtrudeOptions = {}): void {
  ctx.solveForQuery();
  const document = ctx.get();
  const current = document.parts.find(part => part.id === partId);
  if (!current) return fail(`Part ${partId} no longer exists.`);
  if (!current.sketch.entities.some(entity => entity.type !== 'point')) return fail(`Draw ${current.name}’s sketch before extruding it.`);

  const next: CadPart = { ...current };
  if (options.thickness !== undefined) {
    const value = ctx.measure(options.thickness, 'Thickness');
    if (!(value > 0)) fail(`An extrude needs a positive thickness, not ${value}.`);
    next.thickness = value;
    if (typeof options.thickness === 'string') next.thicknessExpression = options.thickness;
    else delete next.thicknessExpression;
  } else if (!(next.thickness > 0)) {
    fail(`An extrude needs a positive thickness, not ${next.thickness}.`);
  }

  if (next.extrude === false) {
    delete next.extrude;
    delete next.suppressed;
  }

  if (options.regions !== undefined) {
    if (options.regions === null) {
      delete next.regions;
    } else {
      if (!options.regions.length) fail('extrude.regions must contain at least one region, or null for the whole sketch.');
      const available = new Set(cadSketchRegions(current, current.sketch.id).map(region => region.id));
      for (const region of options.regions) {
        if (region.sketchId !== current.sketch.id)
          fail('extrude.regions must come from this part’s profile sketch; use d.extrude(region, options) for a face sketch region.');
        if (!available.has(region.regionId)) fail('The selected sketch region no longer exists.');
      }
      next.regions = [...new Set(options.regions.map(region => region.regionId))];
    }
  }

  if (options.inward !== undefined) {
    if (next.drawnOn) {
      next.drawnOn = { ...next.drawnOn };
      if (options.inward) next.drawnOn.inward = true;
      else delete next.drawnOn.inward;
    } else if (options.inward) {
      const owner = next.sketchOf ? document.parts.find(part => part.id === next.sketchOf) : undefined;
      if (next.placement || next.moved || owner?.placement || owner?.moved) {
        fail(`Cannot set inward: true on ${current.name} because it is placed by hand rather than drawn on a plane or face.`);
      }
      next.drawnOn = { on: { plane: 'top' }, offset: 0, inward: true };
    }
  }

  if (options.addTo !== undefined) {
    if (options.addTo === null) {
      delete next.addTo;
    } else {
      if (current.remove) fail(`Cannot set addTo on ${current.name} because it is a remove step.`);
      const copyProblem = copyFaceOperationProblem(next);
      if (copyProblem) fail(copyProblem);
      const target = resolveAddToTarget(ctx, options.addTo, partId);
      next.addTo = target.id;
    }
  }

  if (next.addTo) {
    const target = document.parts.find(part => part.id === next.addTo);
    if (target) {
      const blocked = partIsBuiltOn(document, next, target);
      if (blocked) fail(blocked);
      if (addsRegionsTo(target, next)) {
        if (!target.regions) {
          fail(
            `${target.name} is its whole sketch already; restrict ${target.name}’s regions first or extrude thicker than ${target.thickness} mm.`
          );
        }
        if (!next.regions?.length) {
          fail(`Select regions on ${next.name} before adding to ${target.name}.`);
        }
      }
    }
  }

  finalizeExtrudeDocument(ctx, {
    ...document,
    parts: document.parts.map(part => (part.id === partId ? next : part)),
  });
}

/** Extrudes a solid part face (`part.face(...)`) or a closed sketch region (`sketch.regionAt(...)`) as a boss (`addTo`) or new part. */
export function extrudeTarget(ctx: ExtrudeContext, target: CadPartFace | CadRegionRef, options: CadExtrudeOptions): PartEdit {
  if (!target || typeof target !== 'object') return fail('d.extrude(target, options) needs a part face or sketch region target.');
  if (!options || typeof options !== 'object') return fail('d.extrude(target, options) requires an options object with thickness.');
  ctx.solveForQuery();
  const thickness = ctx.measure(options.thickness, 'Thickness');
  if (!(thickness > 0)) fail(`An extrude needs a positive thickness, not ${thickness}.`);
  const document = ctx.get();
  const explicitName = options.name?.trim();
  if (options.name !== undefined && !explicitName) fail('extrude.name must be a non-empty string.');
  const existingNames = ctx.existingPartNames?.() ?? document.parts.map(part => part.name);
  if (explicitName && existingNames.includes(explicitName)) fail(`There is already a part named ${explicitName}. Choose a different name.`);

  const addTo = options.addTo !== undefined ? resolveAddToTarget(ctx, options.addTo) : undefined;
  const typedThickness = typeof options.thickness === 'string' ? { thicknessExpression: options.thickness } : {};
  let made: CadPart;

  if ('partId' in target && 'face' in target) {
    const host = document.parts.find(part => part.id === target.partId);
    if (!host) return fail('The selected face’s part no longer exists.');
    if (host.extrude === false) return fail(`Cannot extrude a face of ${host.name} because it isn't extruded yet.`);
    if (host.suppressed) return fail(`Cannot extrude a face of ${host.name} because it is suppressed.`);
    if (host.remove) return fail(`Cannot extrude a face of ${host.name} because it is a remove step, not a solid part.`);
    const name = explicitName ?? nextUniquePartName(document, `${host.name} extrude`);
    const face = typeof target.face === 'string' ? target.face : { edge: target.face.edge };
    try {
      made = newExtrudeOnFace(document, { partId: target.partId, face }, name);
    } catch (error) {
      return fail(error instanceof Error ? error.message : 'This face cannot be extruded.');
    }
    made = {
      ...made,
      thickness,
      ...typedThickness,
      ...(options.inward && made.drawnOn && { drawnOn: { ...made.drawnOn, inward: true } }),
      ...(addTo && { addTo: addTo.id }),
    };
  } else {
    const owner = document.parts.find(
      part => part.sketch.id === target.sketchId || cadFaceSketches(part).some(face => face.sketch.id === target.sketchId)
    );
    if (!owner) return fail('The sketch for this region no longer exists.');

    if (owner.sketch.id === target.sketchId) {
      const regions = cadSketchRegions(owner, owner.sketch.id);
      if (!regions.some(region => region.id === target.regionId)) return fail('The selected sketch region no longer exists.');
      const name = explicitName ?? nextUniquePartName(document, `${owner.name} extrude`);
      made = {
        ...newExtrudeOf(document, owner, name),
        thickness,
        ...typedThickness,
        regions: [target.regionId],
        ...(addTo && { addTo: addTo.id }),
      };
      if (options.inward) {
        if (made.drawnOn) {
          made.drawnOn = { ...made.drawnOn, inward: true };
        } else if (owner.placement || owner.moved) {
          fail(
            `Cannot set inward: true when extruding a region of ${owner.name}’s sketch because ${owner.name} is placed by hand rather than drawn on a plane or face.`
          );
        } else {
          made.drawnOn = { on: { plane: 'top' }, offset: 0, inward: true };
        }
      }
      if (addTo) {
        const copyProblem = copyFaceOperationProblem(made);
        if (copyProblem) fail(copyProblem);
        if (addsRegionsTo(addTo, made) && !addTo.regions) {
          fail(
            `${addTo.name} is its whole sketch already; restrict ${addTo.name}’s regions first or extrude thicker than ${addTo.thickness} mm.`
          );
        }
      }
    } else {
      const faceSketch = cadFaceSketches(owner).find(face => face.sketch.id === target.sketchId)!;
      if (owner.extrude === false) return fail(`Cannot extrude a face sketch on ${owner.name} because ${owner.name} isn't extruded yet.`);
      if (owner.suppressed) return fail(`Cannot extrude a face sketch on ${owner.name} because ${owner.name} is suppressed.`);
      if (owner.remove)
        return fail(`Cannot extrude a face sketch on ${owner.name} because ${owner.name} is a remove step, not a solid part.`);
      if (faceSketch.copyId && addTo) return fail('A face sketch on a copy cannot use addTo yet; omit addTo to create a separate part.');
      const copy = faceSketch.copyId ? owner.copies?.find(candidate => candidate.id === faceSketch.copyId) : undefined;
      if (faceSketch.copyId && !copy) return fail('The copy this face sketch sits on no longer exists.');
      if (copy?.suppressed) return fail('Cannot extrude a face sketch on a suppressed copy.');
      const isMirroredCopy = Boolean(copy?.mirrored);

      const regions = cadSketchRegions(owner, faceSketch.sketch.id);
      const region = regions.find(candidate => candidate.id === target.regionId);
      if (!region) return fail('The selected face sketch region no longer exists.');

      let drawnOn: CadDrawnOn;
      if (typeof faceSketch.on === 'object') {
        const floorOf = faceSketch.on.floorOf;
        const evaluatedHost = evaluateCadDocument(document).parts.find(part => part.partId === owner.id);
        const hostCuts = faceSketch.copyId ? evaluatedHost?.copyCuts?.[faceSketch.copyId] : evaluatedHost?.cuts;
        const parentCut = hostCuts?.find(cut => cut.id === floorOf);
        if (!parentCut || parentCut.through) return fail('The pocket floor this sketch sits on no longer exists.');
        drawnOn = {
          on: { partId: owner.id, ...(faceSketch.copyId && { copyId: faceSketch.copyId }), face: parentCut.side },
          offset: -parentCut.to,
          ...(options.inward && { inward: true }),
        };
      } else {
        drawnOn = {
          on: { partId: owner.id, ...(faceSketch.copyId && { copyId: faceSketch.copyId }), face: faceSketch.on },
          offset: 0,
          ...(options.inward && { inward: true }),
        };
      }

      const name = explicitName ?? nextUniquePartName(document, `${owner.name} boss`);
      const probe: CadPart = { ...createCadPart(name, thickness), drawnOn };
      const reframe = drawnOnReframe(document, probe) ?? ((points: CadPoint[]) => points);
      const outlineId = `${owner.id}:outline`;
      let sketch: CadSketch;
      let selectedRegions: string[] | undefined;

      if (isMirroredCopy) {
        // Face sketches on copies live in the source part's frame, whereas a mirrored copy reflects local x -> -x.
        sketch = polygonSketchFromLoops([reframe(mirrorLoop(region.points)), ...region.holes.map(hole => reframe(mirrorLoop(hole)))]);
      } else if (region.curveIds.includes(outlineId)) {
        sketch = polygonSketchFromLoops([reframe(region.points), ...region.holes.map(hole => reframe(hole))]);
      } else {
        const cloned = cloneAndReframeSketch(faceSketch.sketch, reframe);
        sketch = cloned.sketch;
        const clonedRegions = sketchRegions(sketch, CAD_CHORD_TOLERANCE);
        const mappedCurveIds = region.curveIds.map(id => cloned.idMap.get(id)).filter((id): id is string => !!id);
        const reframedOuter = reframe(region.points);
        const reframedHoles = region.holes.map(hole => reframe(hole));
        const targetArea = Math.abs(polygonArea(reframedOuter));
        const interior = regionPointInside(reframedOuter, reframedHoles);
        const matchesSpatially = (candidate: (typeof clonedRegions)[number]) =>
          candidate.holes.length === region.holes.length &&
          Math.abs(Math.abs(polygonArea(candidate.points)) - targetArea) <= 1e-2 * Math.max(1, targetArea) &&
          (!interior || (pointInPolygon(interior, candidate.points) && !candidate.holes.some(hole => pointInPolygon(interior, hole))));
        const sameCurves =
          mappedCurveIds.length === region.curveIds.length
            ? clonedRegions.filter(
                candidate =>
                  candidate.curveIds.length === mappedCurveIds.length && mappedCurveIds.every(id => candidate.curveIds.includes(id))
              )
            : [];
        // Multiple regions can share curveIds (e.g. a circle split by a chord), so always verify spatial containment.
        const matched = sameCurves.find(matchesSpatially) ?? (interior ? clonedRegions.find(matchesSpatially) : undefined);
        if (!matched) {
          // Fallback to reframed polygon loop if a complex region split didn't survive cloning identically.
          sketch = polygonSketchFromLoops([reframedOuter, ...reframedHoles]);
        } else if (clonedRegions.length > 1) {
          selectedRegions = [matched.id];
        }
      }

      made = {
        id: newCadId(),
        name,
        thickness,
        ...typedThickness,
        sketch,
        drawnOn,
        ...(selectedRegions && { regions: selectedRegions }),
        ...(addTo && { addTo: addTo.id }),
      };
    }
  }

  if (ctx.insertPart) {
    ctx.insertPart(made);
    finalizeExtrudeDocument(ctx, ctx.get());
  } else {
    finalizeExtrudeDocument(ctx, { ...document, parts: [...document.parts, made] });
  }
  return ctx.partEdit(made.id);
}
