import {
  cadCopyName,
  cadFaceSketches,
  detachPartCopy,
  setCopyCutDepth,
  designSteps,
  removeCadFeature,
  removeCadVariable,
  removePartCopy,
  removePartCut,
  setPartPattern,
  setCutDepth,
  setCutSuppressed,
  updatePartCut,
  partJointIssue,
  trimCadFolders,
  type CadPartJoint,
  type CadDocument,
  type CadPart,
  type CadPartPattern,
  type DesignStep,
} from '@wbcnc/cad';
import type { DesignEdit, ExistingCutEdit, Len, PartCopy, PartEdit, ScriptStepEdit, ScriptStepSettings } from './editTypes';

/** What a Joint step's `set` changes besides the Subtract settings; giving a Subtract a style makes it a Joint. */
const kJointSettings = ['style', 'count', 'width', 'depth', 'shoulder', 'housing'] as const;
const kJointStyles: readonly string[] = ['tabs', 'tenon', 'flush', 'housed', 'half', 'fingers'];
const kStyleList = "'tabs', 'tenon', 'flush', 'housed', 'half' or 'fingers'";

/**
 * A Joint step's settings with these changes: a number sets one, `null` goes back to the default that follows the parts.
 * A count can be an expression; `count` works it out. A change of style drops the sizes the new style has not.
 */
function jointSettings(
  current: CadPartJoint | undefined,
  settings: ScriptStepSettings,
  count: (expression: string) => number
): CadPartJoint {
  const style = settings.style ?? current?.style;
  if (!style || !kJointStyles.includes(style)) return fail(`A joint's style must be ${kStyleList}.`);
  const split = (value: string) => value === 'half' || value === 'fingers';
  // A change of kind drops the sizes the new style has not; a half lap has no count either.
  const next: CadPartJoint = current && split(current.style) !== split(style) ? { style } : { ...current, style };
  if (style === 'half') {
    delete next.count;
    delete next.countExpression;
  }
  for (const key of ['count', 'width', 'depth', 'shoulder', 'housing'] as const) {
    const value = settings[key];
    if (value === undefined) continue;
    if (value === null) {
      delete next[key];
      if (key === 'count') delete next.countExpression;
    } else if (key === 'count' && typeof value === 'string') next.count = count(value);
    else if (typeof value === 'number' && Number.isFinite(value)) next[key] = value;
    else fail(`A joint's ${key} is a number of ${key === 'count' ? 'tabs' : 'mm'}, or null for its default: not ${JSON.stringify(value)}.`);
    if (key === 'count' && value !== null) {
      if (typeof value === 'string') next.countExpression = value;
      else delete next.countExpression;
    }
  }
  const issue = partJointIssue(next);
  if (issue) fail(issue);
  return next;
}

export class CadScriptError extends Error {}
export const fail = (message: string): never => {
  throw new CadScriptError(message);
};

/**
 * The one item a script means: the only one with this name, else the one with exactly this ID, else the only one whose ID
 * starts with it. `altId` is a second ID an item also answers to.
 */
export function resolveNamed<T extends { id: string }>(
  items: readonly T[],
  query: string,
  what: string,
  nameOf: (item: T) => string | undefined,
  altId?: (item: T) => string
): T {
  const named = items.filter(item => nameOf(item) === query);
  if (named.length > 1) return fail(`More than one ${what} is named ${query}. Use its handle.`);
  if (named[0]) return named[0];
  const ids = (item: T) => (altId ? [item.id, altId(item)] : [item.id]);
  // A whole ID wins over the longer IDs it happens to begin.
  const exact = items.filter(item => ids(item).includes(query));
  if (exact.length === 1) return exact[0]!;
  const matches = items.filter(item => ids(item).some(id => id.startsWith(query)));
  if (matches.length === 1) return matches[0]!;
  return fail(
    matches.length ? `The handle ${query} fits more than one ${what}. Use more of it.` : `There is no ${what} with the handle ${query}.`
  );
}

export function resolveHandle(ids: readonly string[], handle: string, what: string): string {
  return resolveNamed(
    ids.map(id => ({ id })),
    handle,
    what,
    () => undefined
  ).id;
}

export interface EditContext {
  get(): CadDocument;
  set(document: CadDocument): void;
  part(id: string, findPart?: (nameOrId: string) => CadPart): PartEdit;
  copy(partId: string, copyId: string): PartCopy;
  measure(value: Len, what: string, unit?: 'mm' | 'scalar'): number;
}

/** The parts and steps a folder's script may find; the design itself has no scope and finds everything. */
export interface ExistingScope {
  parts(): CadPart[];
  ownsStep(step: DesignStep): boolean;
  label: string;
}

type ExistingApi = Pick<
  DesignEdit,
  'existingCopy' | 'detachCopy' | 'step' | 'removePart' | 'removeCopy' | 'removePattern' | 'removeStep' | 'removeVariable'
>;
export type ExistingEdit = ExistingApi & {
  findPart(name: string): CadPart;
  findSketch(nameOrHandle: string): { partId: string; sketchId: string };
  cut(partId: string, handle: string): ExistingCutEdit;
};

export function existingDesignEdit(ctx: EditContext, scope?: ExistingScope): ExistingEdit {
  const save = (document: CadDocument) => ctx.set(trimCadFolders(document));
  const getPart = (id: string) => ctx.get().parts.find(part => part.id === id) ?? fail(`Part ${id} no longer exists.`);
  const replacePart = (id: string, update: (part: CadPart) => CadPart) =>
    save({ ...ctx.get(), parts: ctx.get().parts.map(part => (part.id === id ? update(part) : part)) });
  const scopeParts = () => scope?.parts() ?? ctx.get().parts;
  const within = scope ? ` in ${scope.label}` : '';
  const sketchStepLabels = () => {
    const profile = new Map<string, string>();
    const face = new Map<string, string>();
    for (const step of designSteps(ctx.get())) {
      if (step.kind === 'sketch') profile.set(step.partId, step.label);
      else if (step.kind === 'faceSketch') face.set(step.id, step.label);
    }
    return { profile, face };
  };
  const findPart = (name: string): CadPart => {
    if (!name.trim()) return fail(`There is no part${within} with an empty name or handle.`);
    const parts = scopeParts();
    const named = parts.filter(part => part.name === name);
    if (named.length > 1) return fail(`More than one part${within} is named ${name}. Use its handle.`);
    if (named[0]) return named[0];
    const exact = parts.filter(part => part.id === name);
    if (exact.length === 1) return exact[0]!;
    const { profile } = sketchStepLabels();
    const bySketch = parts.filter(
      part => !part.sketchOf && !part.faceProfile && (part.sketchName === name || profile.get(part.id) === name)
    );
    if (bySketch.length > 1) return fail(`More than one sketch${within} is named ${name}. Use its handle.`);
    if (bySketch[0]) return bySketch[0];
    const prefix = parts.filter(part => part.id.startsWith(name));
    if (prefix.length === 1) return prefix[0]!;
    if (prefix.length > 1) return fail(`The handle ${name} fits more than one part${within}. Use more of it.`);
    return fail(`There is no part${within} with the handle ${name}.`);
  };
  const findSketch = (query: string): { partId: string; sketchId: string } => {
    if (!query.trim()) return fail(`There is no sketch${within} with an empty name or handle.`);
    const { profile, face } = sketchStepLabels();
    const entries: { partId: string; sketchId: string; sketchNames: string[]; partName?: string; ids: string[] }[] = [];
    for (const part of scopeParts()) {
      if (!part.sketchOf && !part.faceProfile) {
        const names = [part.sketchName, profile.get(part.id)].filter((value): value is string => !!value);
        entries.push({
          partId: part.id,
          sketchId: part.sketch.id,
          sketchNames: [...new Set(names)],
          partName: part.name,
          ids: [`${part.id}:sketch`, part.sketch.id, part.id],
        });
      }
      for (const faceSketch of cadFaceSketches(part)) {
        if (faceSketch.removedBy) continue;
        const label = face.get(faceSketch.id);
        entries.push({
          partId: part.id,
          sketchId: faceSketch.sketch.id,
          sketchNames: label ? [label] : [],
          ids: [faceSketch.id, faceSketch.sketch.id],
        });
      }
    }
    const bySketchName = entries.filter(entry => entry.sketchNames.includes(query));
    if (bySketchName.length > 1) return fail(`More than one sketch${within} is named ${query}. Use its handle.`);
    if (bySketchName[0]) return { partId: bySketchName[0].partId, sketchId: bySketchName[0].sketchId };
    const byPartName = entries.filter(entry => entry.partName === query);
    if (byPartName.length > 1) return fail(`More than one sketch${within} belongs to a part named ${query}. Use its handle.`);
    if (byPartName[0]) return { partId: byPartName[0].partId, sketchId: byPartName[0].sketchId };
    const exactId = entries.filter(entry => entry.ids.includes(query));
    if (exactId.length === 1) return { partId: exactId[0]!.partId, sketchId: exactId[0]!.sketchId };
    const prefixId = entries.filter(entry => entry.ids.some(id => id.startsWith(query)));
    if (prefixId.length === 1) return { partId: prefixId[0]!.partId, sketchId: prefixId[0]!.sketchId };
    if (prefixId.length > 1) return fail(`The handle ${query} fits more than one sketch${within}. Use more of it.`);
    return fail(`There is no sketch${within} with the name or handle ${query}.`);
  };
  const copies = (parts = ctx.get().parts) =>
    parts.flatMap(part =>
      (part.copies ?? []).map((copy, index) => ({ part, copy, name: cadCopyName(part, index), id: `${part.id}:${copy.id}` }))
    );
  const findCopy = (name: string) =>
    resolveNamed(
      copies(scopeParts()),
      name,
      `copy${within}`,
      copy => copy.name,
      copy => copy.copy.id
    );
  const findStep = (name: string): DesignStep =>
    resolveNamed(
      designSteps(ctx.get()).filter(step => !scope || scope.ownsStep(step)),
      name,
      `step${within}`,
      step => step.label
    );
  const checked = (value: Len, what: string, positive = false, unit: 'mm' | 'scalar' = 'mm') => {
    const number = ctx.measure(value, what, unit);
    if (!Number.isFinite(number) || (positive ? number <= 0 : number < 0))
      fail(`${what} must be ${positive ? 'positive' : 'non-negative'}.`);
    return number;
  };
  const removeStep = (input: ScriptStepEdit | string) => {
    const step = findStep(typeof input === 'string' ? input : input.id);
    const document = ctx.get();
    if (step.kind === 'partCut') save(removePartCut(document, step.id));
    else if (step.kind === 'pattern') save(setPartPattern(document, step.partId, null));
    else if (step.kind === 'copy') {
      const part = getPart(step.partId);
      save(removePartCopy(document, part.id, step.copyId!));
    } else if (step.kind === 'faceSketch' || step.kind === 'cut') save(removeCadFeature(document, step.partId, step.id));
    else if (step.kind === 'fillet')
      replacePart(step.partId, part => ({ ...part, fillets: part.fillets?.filter(fillet => fillet.id !== step.id) }));
    else if (step.kind === 'extrude') replacePart(step.partId, part => ({ ...part, extrude: false }));
    else if (step.kind === 'sketch') removePart(step.partId);
    else if (step.kind === 'move') replacePart(step.partId, ({ moved: _moved, placement: _placement, ...part }) => part);
  };
  const removePart = (input: PartEdit | string) => {
    const part = findPart(typeof input === 'string' ? input : input.id);
    const document = ctx.get();
    // Keep dependent sketches/steps as explicit broken references, rather than silently deleting the user's work.
    save({ ...document, parts: document.parts.filter(candidate => candidate.id !== part.id) });
  };
  const setStep = (id: string, settings: ScriptStepSettings) => {
    const step = findStep(id);
    const fields: Record<DesignStep['kind'], readonly string[]> = {
      sketch: [],
      faceSketch: [],
      move: [],
      extrude: ['thickness', 'suppressed'],
      cut: ['depth', 'suppressed'],
      copy: ['suppressed'],
      pattern: ['count', 'spacing', 'axis', 'suppressed'],
      partCut: ['tools', 'targets', 'clearance', 'cornerRelief', 'suppressed', ...kJointSettings],
      mirror: ['suppressed'],
      fillet: ['radius', 'suppressed'],
      draft: ['suppressed'],
      split: ['suppressed'],
    };
    const circularPattern = step.kind === 'pattern' && !!getPart(step.partId).pattern?.circular;
    const allowed = circularPattern ? ['count', 'centered', 'excluded', 'suppressed'] : fields[step.kind];
    const unknown = Object.keys(settings).find(key => !allowed.includes(key));
    if (unknown)
      fail(
        `${circularPattern ? 'Circular pattern' : step.kind} has no setting ${unknown}. Available settings: ${allowed.join(', ') || '(none)'}.`
      );
    if (settings.suppressed !== undefined && typeof settings.suppressed !== 'boolean') fail('suppressed must be true or false.');
    if (settings.centered !== undefined && typeof settings.centered !== 'boolean') fail('centered must be true or false.');
    if (
      settings.excluded !== undefined &&
      settings.excluded !== null &&
      (!Array.isArray(settings.excluded) ||
        settings.excluded.some(index => !Number.isInteger(index) || index < 1 || index >= 200) ||
        new Set(settings.excluded).size !== settings.excluded.length)
    )
      fail('excluded must be null or an array of unique integers from 1 to 199.');
    if ((settings.count === null || settings.depth === null) && step.kind !== 'partCut')
      fail("Only a Joint's count or depth goes back to its default with null.");
    if (step.kind === 'partCut') {
      const partCut = ctx.get().partCuts?.find(candidate => candidate.id === step.id);
      if (!partCut) return fail('This step no longer exists.');
      const jointKeys = kJointSettings.filter(key => settings[key] !== undefined);
      if (jointKeys.length && !partCut.joint && settings.style === undefined)
        fail(`A Subtract has no ${jointKeys[0]}. Give it a style (${kStyleList}) to make it a Joint.`);
      if (jointKeys.length && partCut.operation && partCut.operation !== 'subtract')
        fail("A Union or Intersect can't become a Joint. Remove it and add d.joint(...) instead.");
      const joint = jointKeys.length
        ? jointSettings(partCut.joint, settings, expression => checked(expression, 'Count', true, 'scalar'))
        : undefined;
      const relief = settings.cornerRelief;
      if (relief !== undefined && relief !== 'off' && (typeof relief !== 'object' || relief === null || !('dogbone' in relief)))
        fail("cornerRelief must be 'off' or { dogbone: diameter }.");
      const ids = (items: readonly (PartEdit | PartCopy)[], what: string) => {
        if (!Array.isArray(items) || !items.length) return fail(`${what} needs at least one part or copy.`);
        const all = new Set([...ctx.get().parts.map(part => part.id), ...copies().map(copy => copy.id)]);
        return items.map(item => (all.has(item.id) ? item.id : fail(`There is no ${what} part or copy ${item.id}.`)));
      };
      save(
        updatePartCut(ctx.get(), step.id, {
          ...(settings.tools && { tools: ids(settings.tools, 'Tool') }),
          ...(settings.targets && { targets: ids(settings.targets, 'Target') }),
          ...(settings.clearance !== undefined && {
            clearance: checked(settings.clearance, 'Clearance'),
            clearanceExpression: typeof settings.clearance === 'string' ? settings.clearance : undefined,
          }),
          ...(settings.suppressed !== undefined && { suppressed: settings.suppressed ? (true as const) : undefined }),
          // A Subtract given a style becomes a Joint, which keeps both of its parts.
          ...(joint && { joint, operation: undefined, consumeTools: undefined }),
          ...(relief !== undefined && {
            cornerRelief:
              relief === 'off'
                ? null
                : {
                    diameter: checked(relief.dogbone, 'Cutter diameter', true),
                    ...(typeof relief.dogbone === 'string' && { diameterExpression: relief.dogbone }),
                  },
          }),
        })
      );
      return;
    }
    if (step.kind === 'cut') {
      const feature = getPart(step.partId).features?.find(feature => feature.id === step.id);
      if (feature?.type !== 'cut') return fail('This cut no longer exists.');
      if (settings.depth !== undefined && settings.depth !== null) {
        const depth = settings.depth === 'through' ? 'through' : checked(settings.depth, 'Depth', true);
        const expression = typeof settings.depth === 'string' && settings.depth !== 'through' ? settings.depth : undefined;
        const document = feature.copyId
          ? setCopyCutDepth(ctx.get(), step.partId, feature.copyId, feature.sketchId, feature.regionId, depth, expression)
          : setCutDepth(ctx.get(), step.partId, feature.sketchId, feature.regionId, depth, expression);
        save(document);
      }
      if (settings.suppressed !== undefined) save(setCutSuppressed(ctx.get(), step.partId, step.id, settings.suppressed));
      return;
    }
    if (step.kind === 'extrude') {
      if (settings.thickness !== undefined) ctx.part(step.partId).thickness(settings.thickness);
      if (settings.suppressed !== undefined)
        replacePart(step.partId, part => ({ ...part, suppressed: settings.suppressed ? (true as const) : undefined }));
    }
    if (step.kind === 'pattern') {
      const current = getPart(step.partId).pattern!;
      const count = settings.count == null ? current.count : Math.floor(checked(settings.count, 'Count', true, 'scalar') + 1e-9);
      const spacing = settings.spacing === undefined ? current.spacing : ctx.measure(settings.spacing, 'Spacing');
      const axis = settings.axis ?? current.axis;
      if (!['x', 'y', 'z'].includes(axis)) fail('Pattern axis must be x, y or z.');
      if (!(count >= 1 && count <= 200)) fail('A part pattern needs 1 to 200 parts.');
      const next: Omit<CadPartPattern, 'id'> = {
        ...current,
        count,
        spacing,
        axis,
        ...(settings.count !== undefined && { countExpression: typeof settings.count === 'string' ? settings.count : undefined }),
        ...(settings.spacing !== undefined && { spacingExpression: typeof settings.spacing === 'string' ? settings.spacing : undefined }),
        ...(settings.suppressed !== undefined && { suppressed: settings.suppressed ? (true as const) : undefined }),
        ...(settings.centered !== undefined && { centered: settings.centered ? (true as const) : undefined }),
        ...(settings.excluded !== undefined && {
          excluded: settings.excluded === null ? undefined : [...settings.excluded].sort((a, b) => a - b),
        }),
      };
      save(setPartPattern(ctx.get(), step.partId, next));
    }
    if (step.kind === 'copy')
      replacePart(step.partId, part => ({
        ...part,
        copies: part.copies?.map(copy =>
          copy.id === step.copyId
            ? {
                ...copy,
                suppressed: settings.suppressed === undefined ? copy.suppressed : settings.suppressed ? (true as const) : undefined,
              }
            : copy
        ),
      }));
    if (step.kind === 'fillet')
      replacePart(step.partId, part => ({
        ...part,
        fillets: part.fillets?.map(fillet =>
          fillet.id === step.id
            ? {
                ...fillet,
                ...(settings.radius !== undefined && {
                  radius: checked(settings.radius, 'Radius', true),
                  radiusExpression: typeof settings.radius === 'string' ? settings.radius : undefined,
                }),
                ...(settings.suppressed !== undefined && { suppressed: settings.suppressed ? (true as const) : undefined }),
              }
            : fillet
        ),
      }));
  };
  return {
    findPart,
    findSketch,
    existingCopy(name) {
      const found = findCopy(name);
      return ctx.copy(found.part.id, found.copy.id);
    },
    step(name) {
      const found = findStep(name);
      return { id: found.id, kind: found.kind, set: settings => setStep(found.id, settings), remove: () => removeStep(found.id) };
    },
    removePart,
    detachCopy(input, name) {
      const found = findCopy(typeof input === 'string' ? input : input.id);
      const result = detachPartCopy(ctx.get(), found.part.id, found.copy.id, name);
      if ('error' in result) return fail(result.error);
      save(result.document);
      return ctx.part(result.partId, findPart);
    },
    removeCopy(input) {
      const found = findCopy(typeof input === 'string' ? input : input.id);
      if (found.copy.pattern) return fail('This is a pattern copy. Change the pattern count or detach the copy before removing it.');
      save(removePartCopy(ctx.get(), found.part.id, found.copy.id));
    },
    removePattern(input) {
      const part = findPart(typeof input === 'string' ? input : input.id);
      if (!part.pattern) return fail(`${part.name} has no pattern.`);
      save(setPartPattern(ctx.get(), part.id, null));
    },
    removeStep,
    removeVariable(name) {
      const variable = resolveNamed(ctx.get().variables ?? [], name, 'variable', variable => variable.name);
      const result = removeCadVariable(ctx.get(), variable.id);
      if ('error' in result) return fail(result.error);
      save(result.document);
    },
    cut(partId, handle) {
      const id = resolveHandle(
        (getPart(partId).features ?? []).filter(feature => feature.type === 'cut').map(feature => feature.id),
        handle,
        'cut'
      );
      return {
        id,
        depth: value => setStep(id, { depth: value }),
        suppress: value => setStep(id, { suppressed: value }),
        remove: () => removeStep(id),
      };
    },
  };
}
