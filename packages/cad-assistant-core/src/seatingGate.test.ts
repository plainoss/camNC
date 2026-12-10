import { addRectangle, createCadDocument, createCadPart, setCadConstruction, type CadConstruction, type CadDocument } from '@wbcnc/cad';
import { describe, expect, it } from 'vitest';
import {
  evaluateSeatingConstruction,
  openRequests,
  seatingConstructionCheck,
  seatingConstructionNotice,
  type AssistantConversationMessage,
} from './seatingGate';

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
    const user = (text: string): AssistantConversationMessage => ({ role: 'user', text });
    const applied: AssistantConversationMessage = {
      role: 'user',
      event: true,
      proposalOutcome: 'applied',
      text: 'Application event (data): applied.',
    };
    const discarded: AssistantConversationMessage = { ...applied, proposalOutcome: 'discarded' };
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

  it('allows explicit custom/glued/flush/blind-mortise seating past the hard block with a clear unverified disclaimer', () => {
    const customChairRequest = ['Build a glued modern chair with non-overlapping flush blind mortise-and-tenon joints.'];
    expect(seatingConstructionCheck(base, looseStool(base), customChairRequest)).toBeUndefined();
    const evaluation = evaluateSeatingConstruction(base, looseStool(base), customChairRequest);
    expect(evaluation.check).toBeUndefined();
    expect(evaluation.warning).toMatchObject({ code: 'custom-seating-unverified' });
    expect(evaluation.warning?.message).toMatch(/frameStool, panelChair, or stepStool/);
    expect(seatingConstructionNotice(base, looseStool(base), customChairRequest)).toEqual(evaluation.warning);

    // Generic requests still default to the verified patterns (no unverified notice, hard block enforced).
    for (const generic of [
      'Build a chair.',
      'Build a modern chair.',
      'Build a dining chair.',
      'Build a glued stool.',
      'Build a glue-free chair.',
    ]) {
      const res = evaluateSeatingConstruction(base, looseStool(base), [generic]);
      expect(res.check?.passed, generic).toBe(false);
      expect(res.warning, generic).toBeUndefined();
    }

    // Switching back to the standard pattern re-enables the gate.
    expect(
      seatingConstructionCheck(base, looseStool(base), [
        'Build a custom glued chair.',
        'Actually, use the standard panelChair pattern instead.',
      ])?.passed
    ).toBe(false);

    // Confirming an assistant ask_user question about custom seating also unlocks the gate with the disclaimer.
    const confirmedMessages: AssistantConversationMessage[] = [
      { role: 'user', text: 'Build a sleek minimalist chair.' },
      {
        role: 'assistant',
        text: '',
        calls: [
          {
            name: 'ask_user',
            arguments: {
              question: 'panelChair uses protruding keyed through-tenons. Would you like a custom unverified chair instead?',
            },
          },
        ],
      },
      { role: 'user', text: 'Yes' },
    ];
    const confirmedEval = evaluateSeatingConstruction(
      base,
      looseStool(base),
      ['Build a sleek minimalist chair.', 'Yes'],
      confirmedMessages
    );
    expect(confirmedEval.check).toBeUndefined();
    expect(confirmedEval.warning?.code).toBe('custom-seating-unverified');
  });
});
