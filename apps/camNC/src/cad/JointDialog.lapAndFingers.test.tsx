import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { cadVariableScope, createCadPart, createPlateDocument, designSteps, type CadDocument, type CadPartCut } from '@wbcnc/cad';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JointDialog } from './JointDialog';
import { withJoint } from './jointChange';

afterEach(cleanup);

function design(): CadDocument {
  const document = createPlateDocument({ width: 300, height: 600, thickness: 18 });
  document.parts[0]!.name = 'Side';
  return { ...document, parts: [...document.parts, { ...createCadPart('Front', 18), id: 'front' }] };
}

const style = () => screen.getByRole('combobox', { name: 'Joint style' }) as HTMLSelectElement;

/** A new joint with `front` picked, its style chosen, then the side picked into the second box. */
function picked(document: CadDocument, value: 'half' | 'fingers', onSave: (change: unknown) => void) {
  const dialog = (pick: { partId: string; seq: number } | null) => (
    <JointDialog document={document} tool="front" pick={pick} onSave={onSave} onClose={() => {}} />
  );
  const view = render(dialog(null));
  fireEvent.change(style(), { target: { value } });
  view.rerender(dialog({ partId: document.parts[0]!.id, seq: 1 }));
}

describe('a half lap and a finger joint', () => {
  it.each([
    ['half', 'Half lap', 'Crossing parts', /crosses|cross/],
    ['fingers', 'Finger joint', 'Mating parts', /corner/],
  ] as const)('names %s’s boxes for the parts it joins, and keeps both parts', async (value, label, targets, where) => {
    const document = design(),
      onSave = vi.fn();
    picked(document, value, onSave);
    expect(screen.getByRole('option', { name: label })).toHaveProperty('selected', true);
    expect(within(screen.getByRole('group', { name: 'Parts' })).getByText('Front')).toBeDefined();
    expect(within(screen.getByRole('group', { name: targets })).getByText('Side')).toBeDefined();
    expect(screen.getByText(/overlapping/).textContent).toMatch(where);
    // Nothing is used up, and the tenon sizes don't apply.
    expect(screen.queryByRole('checkbox', { name: 'Keep tools' })).toBeNull();
    for (const name of ['Tabs', 'Width', 'Length', 'Shoulder']) expect(screen.queryByRole('textbox', { name })).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'Fingers' }) === null).toBe(value === 'half');
    fireEvent.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() =>
      expect(onSave).toHaveBeenCalledWith(
        expect.objectContaining({
          tools: ['front'],
          targets: [document.parts[0]!.id],
          clearance: 0.1,
          joint: { style: value },
          cornerRelief: expect.objectContaining({ diameter: expect.any(Number) }),
        })
      )
    );
  });

  it('starts a finger joint at 5 fingers, and saves a count variable as its expression', async () => {
    const document = { ...design(), variables: [{ id: 'count', name: 'count', expression: '7' }] };
    const onSave = vi.fn();
    const dialog = (pick: { partId: string; seq: number } | null) => (
      <JointDialog document={document} tool="front" variables={cadVariableScope(document)} pick={pick} onSave={onSave} onClose={() => {}} />
    );
    const view = render(dialog(null));
    fireEvent.change(style(), { target: { value: 'fingers' } });
    view.rerender(dialog({ partId: document.parts[0]!.id, seq: 1 }));
    expect(screen.getByRole('textbox', { name: 'Fingers' })).toHaveAttribute('placeholder', '5');
    fireEvent.change(screen.getByRole('textbox', { name: 'Fingers' }), { target: { value: '#count' } });
    fireEvent.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() =>
      expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ joint: { style: 'fingers', count: 7, countExpression: '#count' } }))
    );
  });

  it.each(['2.5', '1', 'garbage', '2 mm'])('refuses a finger count of %s until it is corrected', async value => {
    const document = design(),
      onSave = vi.fn();
    const step: CadPartCut = {
      id: 'j',
      tools: ['front'],
      targets: [document.parts[0]!.id],
      clearance: 0.2,
      joint: { style: 'fingers', count: 5 },
    };
    render(<JointDialog document={document} step={step} onSave={onSave} onClose={() => {}} />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Fingers' }), { target: { value } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBeTruthy());
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('textbox', { name: 'Fingers' }), { target: { value: '6' } });
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ joint: { style: 'fingers', count: 6 } })));
  });

  it.each([
    [{ style: 'fingers', count: 7 }, '7'],
    [{ style: 'fingers', count: 7, countExpression: '#count' }, '#count'],
  ] as const)('opens a saved finger joint %j', (joint, text) => {
    const document = design();
    const step: CadPartCut = { id: 'j', tools: ['front'], targets: [document.parts[0]!.id], clearance: 0.2, joint };
    render(<JointDialog document={document} step={step} onSave={() => {}} onClose={() => {}} />);
    expect(style().value).toBe('fingers');
    expect(screen.getByRole('textbox', { name: 'Fingers' })).toHaveProperty('value', text);
  });

  it.each(['half', 'fingers'] as const)('refuses a %s on a single copy', async value => {
    const document = design(),
      side = document.parts[0]!,
      onSave = vi.fn();
    side.copies = [{ id: 'pattern:1' }];
    const step: CadPartCut = { id: 'j', tools: ['front'], targets: [`${side.id}:pattern:1`], clearance: 0.2, joint: { style: value } };
    render(<JointDialog document={document} step={step} onSave={onSave} onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/can’t join a single copy/));
    expect(onSave).not.toHaveBeenCalled();
  });

  it('drops the tenon sizes when a tenon joint becomes a half lap', async () => {
    const document = design(),
      onSave = vi.fn();
    const step: CadPartCut = {
      id: 'j',
      tools: ['front'],
      targets: [document.parts[0]!.id],
      clearance: 0.2,
      joint: { style: 'tenon', width: 30, shoulder: 4 },
    };
    render(<JointDialog document={document} step={step} onSave={onSave} onClose={() => {}} />);
    fireEvent.change(style(), { target: { value: 'half' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ joint: { style: 'half' } })));
  });

  it('adds a half lap to the feature list with its fit', () => {
    const document = design();
    const added = withJoint(document, undefined, {
      tools: ['front'],
      targets: [document.parts[0]!.id],
      clearance: 0.2,
      joint: { style: 'half' },
      cornerRelief: null,
    });
    const step = designSteps(added).find(candidate => candidate.kind === 'partCut')!;
    expect([step.label, step.detail]).toEqual(['Joint 1', 'half lap, fit 0.2 mm']);
    expect(added.partCuts![0]).not.toHaveProperty('operation');
  });
});
