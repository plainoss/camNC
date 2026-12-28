import {
  addRectangle,
  createCadDocument,
  createCadPart,
  evaluateCadDocument,
  setCadConstruction,
  type CadConstruction,
  type CadDocument,
  type CadPart,
  type CadPartCut,
} from '@wbcnc/cad';
import { describe, expect, it } from 'vitest';
import { computeDiffScope, instanceKey, kRootFolderKey } from './stabilityDiffScope';
import { buildConnectivityGraph, countComponentsForKeys, cutHandleForReach, evaluatedCutterMm } from './stabilityGraph';

function rectPart(id: string, name: string, at: [number, number, number], size: [number, number, number]): CadPart {
  const part = createCadPart(name, size[2]);
  return {
    ...part,
    id,
    sketch: addRectangle(part.sketch, { x: 0, y: 0, width: size[0], height: size[1], dimensioned: true, positioned: true }),
    placement: { position: at, rotation: [0, 0, 0, 1] },
  };
}

function makePlan(id: string, folderId: string, partIds: string[]): CadConstruction {
  const members = partIds.map((partId, i) => ({ role: `r${i}`, partId }));
  const roles = members.map(m => m.role);
  return {
    id,
    folderId,
    recipe: 'frame-stool-glued-v1',
    parameters: [{ name: 'board', variableId: 'board-variable' }],
    members,
    materials: [
      {
        roles,
        kind: 'plywood',
        grain: 'profile-x',
        stock: 'nominal',
        stockVariableId: 'board-variable',
        service: 'conditioned-dry-interior',
      },
    ],
    connections: [{ id: 'c1', kind: 'glued-shouldered-tenon', roles, hardwareIds: [] }],
    hardware: [],
    assembly: [{ action: 'square-and-cure', roles, hardwareIds: [], axis: '+z' }],
  };
}

describe('computeDiffScope', () => {
  it('returns allInScope=true when base is missing or has no drawn geometry', () => {
    const a = rectPart('p1', 'Board A', [0, 0, 0], [100, 60, 18]);
    const active: CadDocument = {
      ...createCadDocument('Test'),
      parts: [a],
      folders: [{ id: 'f1', name: 'Box', partIds: ['p1'] }],
      partCuts: [{ id: 'cut1', operation: 'subtract', targets: ['p1'], tools: ['p1'], clearance: 0 }],
    };

    const fromUndefined = computeDiffScope(undefined, active);
    expect(fromUndefined.allInScope).toBe(true);
    expect(fromUndefined.touchedPartIds).toEqual(new Set(['p1']));
    expect(fromUndefined.touchedStepIds).toEqual(new Set(['cut1']));
    expect(fromUndefined.touchedFolderKeys).toEqual(new Set([kRootFolderKey, 'f1']));

    const blankBase = createCadDocument('Blank');
    expect(computeDiffScope(blankBase, active).allInScope).toBe(true);
  });

  it('excludes untouched parts and scopes only to modified or added parts', () => {
    const a = rectPart('p1', 'Untouched', [0, 0, 0], [100, 60, 18]);
    const b = rectPart('p2', 'Edited', [200, 0, 0], [100, 60, 18]);
    const base: CadDocument = { ...createCadDocument('Base'), parts: [a, b] };
    const bEdited: CadPart = { ...b, thickness: 12 };
    const c = rectPart('p3', 'Added', [400, 0, 0], [80, 40, 18]);
    const active: CadDocument = { ...base, parts: [a, bEdited, c] };

    const scope = computeDiffScope(base, active);
    expect(scope.allInScope).toBe(false);
    expect(scope.touchedPartIds.has('p1')).toBe(false);
    expect(scope.touchedPartIds).toEqual(new Set(['p2', 'p3']));
    expect(scope.touchedFolderKeys).toEqual(new Set([kRootFolderKey]));
  });

  it('marks folder-moved parts and both source and destination folders as touched', () => {
    const a = rectPart('p1', 'Panel', [0, 0, 0], [100, 60, 18]);
    const b = rectPart('p2', 'Side', [200, 0, 0], [100, 60, 18]);
    const base: CadDocument = {
      ...createCadDocument('Base'),
      parts: [a, b],
      folders: [
        { id: 'f1', name: 'Source', partIds: ['p1'] },
        { id: 'f2', name: 'Target', partIds: ['p2'] },
      ],
    };
    const active: CadDocument = {
      ...base,
      folders: [
        { id: 'f1', name: 'Source', partIds: [] },
        { id: 'f2', name: 'Target', partIds: ['p1', 'p2'] },
      ],
    };

    const scope = computeDiffScope(base, active);
    expect(scope.allInScope).toBe(false);
    expect(scope.touchedPartIds).toEqual(new Set(['p1']));
    expect(scope.touchedFolderKeys).toEqual(new Set(['f1', 'f2']));
  });

  it('marks surviving referenced parts and steps when a bridging part is deleted', () => {
    const left = rectPart('p1', 'Left', [0, 0, 0], [100, 60, 18]);
    const rail = rectPart('p2', 'Rail', [90, 0, 0], [120, 40, 18]);
    const right = rectPart('p3', 'Right', [200, 0, 0], [100, 60, 18]);
    const attached: CadPart = {
      ...rectPart('p4', 'Trim', [0, 0, 18], [50, 20, 6]),
      addTo: 'p2',
    };
    const untouched = rectPart('p5', 'Standalone', [600, 0, 0], [80, 80, 18]);
    const step: CadPartCut = { id: 's1', operation: 'subtract', targets: ['p1', 'p3'], tools: ['p2'], clearance: 0 };
    const base: CadDocument = {
      ...createCadDocument('Base'),
      parts: [left, rail, right, attached, untouched],
      partCuts: [step],
    };
    // Delete bridging Rail ('p2') while keeping surviving step/addTo references.
    const active: CadDocument = {
      ...base,
      parts: [left, right, attached, untouched],
    };

    const scope = computeDiffScope(base, active);
    expect(scope.allInScope).toBe(false);
    expect(scope.touchedPartIds).toEqual(new Set(['p1', 'p3', 'p4']));
    expect(scope.touchedPartIds.has('p5')).toBe(false);
    expect(scope.touchedStepIds).toEqual(new Set(['s1']));
    expect(scope.touchedFolderKeys).toEqual(new Set([kRootFolderKey]));
  });

  it('marks surviving targets, tools, and folder when a PartCut step is deleted', () => {
    const left = rectPart('p1', 'Left', [0, 0, 0], [100, 60, 18]);
    const shelf = rectPart('p2', 'Shelf', [80, 0, 0], [120, 60, 18]);
    const untouched = rectPart('p3', 'Other', [500, 0, 0], [100, 60, 18]);
    const step: CadPartCut = { id: 'join1', operation: 'subtract', targets: ['p1'], tools: ['p2'], clearance: 0 };
    const base: CadDocument = {
      ...createCadDocument('Base'),
      parts: [left, shelf, untouched],
      folders: [{ id: 'f1', name: 'Cabinet', partIds: ['p1', 'p2'], partCutIds: ['join1'] }],
      partCuts: [step],
    };
    const active: CadDocument = {
      ...base,
      folders: [{ id: 'f1', name: 'Cabinet', partIds: ['p1', 'p2'], partCutIds: [] }],
      partCuts: [],
    };

    const scope = computeDiffScope(base, active);
    expect(scope.allInScope).toBe(false);
    expect(scope.touchedPartIds).toEqual(new Set(['p1', 'p2']));
    expect(scope.touchedPartIds.has('p3')).toBe(false);
    expect(scope.touchedFolderKeys).toEqual(new Set(['f1']));
  });
});

describe('buildConnectivityGraph & countComponentsForKeys', () => {
  it('counts connected components accurately across isolated, linked, and cyclic keys', () => {
    const adj = new Map<string, Set<string>>([
      ['a', new Set(['b', 'c'])],
      ['b', new Set(['a', 'c'])],
      ['c', new Set(['b', 'a'])],
      ['d', new Set()],
      ['e', new Set(['f'])],
      ['f', new Set(['e'])],
    ]);
    expect(countComponentsForKeys([], adj)).toBe(0);
    expect(countComponentsForKeys(['a', 'b', 'c'], adj)).toBe(1);
    expect(countComponentsForKeys(['a', 'b', 'c', 'd', 'e', 'f'], adj)).toBe(3);
  });

  it('isolates suppressed construction folders and detects disconnected floating components', () => {
    const a = rectPart('p1', 'Leg A', [0, 0, 0], [40, 40, 18]);
    const b = rectPart('p2', 'Leg B', [200, 0, 0], [40, 40, 18]);
    const doc = setCadConstruction(
      {
        ...createCadDocument('Test'),
        parts: [a, b],
        folders: [{ id: 'f-sup', name: 'Suppressed', partIds: ['p1', 'p2'], suppressed: true }],
      },
      makePlan('plan1', 'f-sup', ['p1', 'p2'])
    );
    const evalParts = evaluateCadDocument(doc).parts;

    const graph = buildConnectivityGraph(doc, evalParts, false);
    expect(graph.constructionMemberKeys.size).toBe(0);
    expect(graph.adj.get(instanceKey('p1'))?.size).toBe(0);
    expect(graph.unjoinedKeys).toEqual(new Set([instanceKey('p1'), instanceKey('p2')]));
    expect(
      countComponentsForKeys(
        graph.byFolder.get('f-sup')!.map(m => m.key),
        graph.adj
      )
    ).toBe(2);
  });

  it('connects parts joined by active PartCut 2D cuts and ignores suppressed cuts', () => {
    const a = rectPart('p1', 'Side', [0, 0, 0], [100, 100, 18]);
    const b = rectPart('p2', 'Shelf', [10, 10, 0], [100, 40, 18]);
    const c = rectPart('p3', 'Loose', [400, 0, 0], [60, 60, 18]);
    const doc: CadDocument = {
      ...createCadDocument('Joined'),
      parts: [a, b, c],
      partCuts: [
        { id: 'step-active', operation: 'subtract', targets: ['p1'], tools: ['p2'], clearance: 0 },
        { id: 'step-supp', operation: 'subtract', targets: ['p1'], tools: ['p3'], clearance: 0, suppressed: true },
      ],
    };
    const rectCut = (id: string, x: number, y: number) => ({
      id,
      regionId: id,
      outline: [
        { x, y },
        { x: x + 20, y },
        { x: x + 20, y: y + 20 },
        { x, y: y + 20 },
      ],
      islands: [],
      through: true,
      side: 'top' as const,
      from: 0,
      to: 18,
    });
    const evalParts = evaluateCadDocument(doc).parts.map(ep =>
      ep.partId === 'p1' ? { ...ep, cuts: [rectCut('cut-parts:step-active:p2', 10, 10), rectCut('cut-parts:step-supp:p3', 50, 50)] } : ep
    );

    const graph = buildConnectivityGraph(doc, evalParts, false, id => id === 'p3');
    expect(graph.adj.get(instanceKey('p1'))?.has(instanceKey('p2'))).toBe(true);
    expect(graph.adj.get(instanceKey('p1'))?.has(instanceKey('p3'))).toBe(false);
    expect(graph.unjoinedKeys).toEqual(new Set([instanceKey('p3')]));
    expect(
      countComponentsForKeys(
        graph.byFolder.get(kRootFolderKey)!.map(m => m.key),
        graph.adj
      )
    ).toBe(2);
    expect(graph.metaByKey.get(instanceKey('p1'))?.touched).toBe(false);
    expect(graph.metaByKey.get(instanceKey('p3'))?.touched).toBe(true);
  });

  it('resolves cutHandleForReach and evaluatedCutterMm accurately', () => {
    const tool = rectPart('t1', 'Tenon', [0, 0, 0], [40, 20, 18]);
    const doc: CadDocument = {
      ...createCadDocument('Vars'),
      parts: [tool],
      variables: [{ id: 'v1', name: 'cutter', expression: '3.175mm' }],
    };
    expect(cutHandleForReach('cut-parts:s1:t1#2', doc)).toBe('Tenon#2');
    expect(cutHandleForReach('cut-parts:s1:missing', doc)).toBe('a part that is gone');
    expect(evaluatedCutterMm(doc)).toBeCloseTo(3.175, 4);
  });
});
