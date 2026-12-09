import {
  addRectangle,
  createCadDocument,
  createCadPart,
  createPlateDocument,
  setCadConstruction,
  type CadConstruction,
  type CadDocument,
} from '@wbcnc/cad';
import { describe, expect, it, vi } from 'vitest';
import { defaultProvider } from './keyStore';
import { runDesignAssistant, type AssistantRunOptions } from './loop';
import type { AssistantMessage } from './provider';
import { seatingConstructionCheck, openRequests } from './seatingGate';

const board = (name: string, z: number) => {
  const part = createCadPart(name, 18);
  part.sketch = addRectangle(part.sketch, { x: 0, y: 0, width: 300, height: 300, dimensioned: true, positioned: true });
  part.placement = { position: [0, 0, z], rotation: [0, 0, 0, 1] };
  return part;
};
/** A plausible-looking stool: a seat resting on a top board, with nothing holding the two together. */
function looseStool(base: CadDocument): CadDocument {
  return { ...base, revision: base.revision + 1, parts: [...base.parts, board('Seat', 632), board('Frame top', 614)] };
}
/** Declares a plan joining the last `count` pieces. Only membership matters to the gate; inspection measures the rest. */
function planned(document: CadDocument, count = document.parts.length): CadDocument {
  const members = document.parts.slice(-count).map((part, index) => ({ role: `member-${index}`, partId: part.id }));
  const roles = members.map(member => member.role);
  const plan: CadConstruction = {
    id: 'plan',
    folderId: 'stool-folder',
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
    connections: [{ id: 'joint', kind: 'glued-shouldered-tenon', roles, hardwareIds: [] }],
    hardware: [],
    assembly: [{ action: 'square-and-cure', roles, hardwareIds: [], axis: '+z' }],
  };
  return setCadConstruction(
    { ...document, folders: [{ id: 'stool-folder', name: 'Stool', partIds: members.map(member => member.partId) }] },
    plan
  );
}

describe('seating construction gate', () => {
  const base = createCadDocument('Empty');
  it('refuses new chair or stool pieces that no construction plan joins', () => {
    const check = seatingConstructionCheck(base, looseStool(base), ['Build a stool.']);
    expect(check).toMatchObject({ passed: false, actual: ['Seat', 'Frame top'] });
    expect(check?.message).toMatch(/frameStool, panelChair or stepStool/);
    // Planning only the frame still leaves the loose seat.
    expect(seatingConstructionCheck(base, planned(looseStool(base), 1), ['A chair, please'])?.actual).toEqual(['Seat']);
  });

  it('accepts planned pieces, other requests and pieces already in the open design', () => {
    expect(seatingConstructionCheck(base, planned(looseStool(base)), ['Build a stool.'])).toBeUndefined();
    expect(seatingConstructionCheck(base, looseStool(base), ['Build a shelf.'])).toBeUndefined();
    const existing = looseStool(base);
    expect(seatingConstructionCheck(existing, existing, ['Make the stool taller.'])).toBeUndefined();
    // Saying what a piece is not doesn't ask for seating.
    expect(seatingConstructionCheck(base, looseStool(base), ["It's a plant stand, not a stool."])).toBeUndefined();
    expect(seatingConstructionCheck(base, looseStool(base), ['A low table, no chair.'])).toBeUndefined();
    expect(seatingConstructionCheck(base, looseStool(base), ['Not a chair: a stool, please.'])?.passed).toBe(false);
  });

  it('holds only the requests since the last applied proposal to the seating rule', () => {
    const user = (text: string): AssistantMessage => ({ role: 'user', text });
    const applied: AssistantMessage = { role: 'user', event: true, proposalOutcome: 'applied', text: 'Application event (data): applied.' };
    const discarded: AssistantMessage = { ...applied, proposalOutcome: 'discarded' };
    // A stool applied earlier doesn't make a later shelf a seating request.
    const later = openRequests([
      user('Build a stool.'),
      { role: 'assistant', text: 'Proposal: a stool.' },
      applied,
      user('Now add a shelf.'),
    ]);
    expect(later).toEqual(['Now add a shelf.']);
    expect(seatingConstructionCheck(base, looseStool(base), later)).toBeUndefined();
    // While the stool is still being worked out, the answers to its questions stay part of it.
    const open = openRequests([user('Build a stool.'), { role: 'assistant', text: 'Question: how tall?' }, user('650 mm.')]);
    expect(seatingConstructionCheck(base, looseStool(base), open)?.passed).toBe(false);
    // A discarded proposal leaves the request open.
    expect(openRequests([user('Build a stool.'), discarded, user('Taller.')])).toEqual(['Build a stool.', 'Taller.']);
  });

  it('exempts miniature, toy, and dollhouse seating requests from the load-bearing gate', () => {
    for (const prompt of [
      'Build a dollhouse chair.',
      'Build a doll house stool.',
      "Build a doll's house chair.",
      'Make a miniature stool.',
      'Design a mini chair.',
      'Create a toy stool.',
      'Build a scale model chair.',
    ]) {
      expect(seatingConstructionCheck(base, looseStool(base), [prompt])).toBeUndefined();
    }
    // Negated miniature/toy phrasing still requires load-bearing construction.
    expect(seatingConstructionCheck(base, looseStool(base), ['Not a toy chair: build a kids step stool.'])?.passed).toBe(false);
  });

  it('exempts newly added solid parts when all are <= 6mm thick or overall height < 150mm', () => {
    const thinBoard = (name: string, z: number, thickness: number) => {
      const part = createCadPart(name, thickness);
      part.sketch = addRectangle(part.sketch, { x: 0, y: 0, width: 100, height: 100, dimensioned: true, positioned: true });
      part.placement = { position: [0, 0, z], rotation: [0, 0, 0, 1] };
      return part;
    };
    const thinChair: CadDocument = {
      ...base,
      revision: base.revision + 1,
      parts: [...base.parts, thinBoard('Seat', 200, 3), thinBoard('Back', 203, 6)],
    };
    expect(seatingConstructionCheck(base, thinChair, ['Build a chair.'])).toBeUndefined();

    const shortStool: CadDocument = {
      ...base,
      revision: base.revision + 1,
      parts: [...base.parts, board('Seat', 100), board('Leg', 0)],
    };
    expect(seatingConstructionCheck(base, shortStool, ['Build a stool.'])).toBeUndefined();

    // Mixed thicknesses where one new part exceeds 6mm and overall height >= 150mm is still gated.
    const mixedTallChair: CadDocument = {
      ...base,
      revision: base.revision + 1,
      parts: [...base.parts, thinBoard('Seat', 200, 4), thinBoard('Side', 0, 18)],
    };
    expect(seatingConstructionCheck(base, mixedTallChair, ['Build a chair.'])?.passed).toBe(false);
  });

  it('keeps the assistant from proposing a loose stool, and proposes it once a plan joins every piece', async () => {
    const plate = createPlateDocument();
    for (const [document, expected] of [
      [looseStool(plate), 'exhausted'],
      [planned(looseStool(plate), 2), 'proposal'],
    ] as const) {
      const replies: AssistantMessage[] = [
        { role: 'assistant', text: '', calls: [{ id: 'c1', name: 'check_design', arguments: { source: 'stool' } }] },
        { role: 'assistant', text: 'Proposal: a 650 mm stool.' },
      ];
      const options: AssistantRunOptions = {
        base: plate,
        config: { ...defaultProvider, model: 'recorded' },
        key: 'private',
        context: '',
        guide: 'Guide',
        examples: {},
        signal: new AbortController().signal,
        messages: [{ role: 'user', text: 'Build a stool, 650 mm tall.' }],
        request: vi.fn(async () => replies.shift()!),
        check: vi.fn(async () => ({ ok: true, document, report: { ok: true } })),
      };
      const result = await runDesignAssistant(options);
      expect(result.status).toBe(expected);
      const tool = result.messages.find(message => message.role === 'tool' && message.callId === 'c1')!;
      expect(JSON.parse(tool.text).ok).toBe(expected === 'proposal');
      if (expected === 'exhausted') {
        // The offer is refused: there is no proposal to apply, and the check told the model what to repair.
        expect(result.proposal).toBeUndefined();
        expect(result.stopReason).toContain('no check of it passed');
        expect(tool.text).toContain('seating construction');
      }
    }
  });
});
