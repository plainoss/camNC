import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createCadPart, createPlateDocument, type CadDocument, type CadPartCut } from '@wbcnc/cad';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JointDialog } from './JointDialog';
import { withJoint } from './jointChange';

afterEach(cleanup);

function design(): CadDocument {
  const document = createPlateDocument({ width: 300, height: 200, thickness: 18 });
  document.parts[0]!.name = 'Shelf';
  return {
    ...document,
    parts: [...document.parts, { ...createCadPart('Side', 18), id: 'side' }, { ...createCadPart('Leg', 45), id: 'leg' }],
  };
}

describe('the joint dialog', () => {
  it('picks the mortise parts next, and saves tabs and slots with a glue fit and bone corners by default', async () => {
    const document = design(),
      shelf = document.parts[0]!;
    const onSave = vi.fn();
    const dialog = (pick: { partId: string; seq: number } | null) => (
      <JointDialog document={document} tool={shelf.id} pick={pick} onSave={onSave} onClose={() => {}} />
    );
    const view = render(dialog(null));
    view.rerender(dialog({ partId: 'side', seq: 1 }));
    expect(within(screen.getByRole('group', { name: 'Mortise parts' })).getByText('Side')).toBeDefined();
    expect((screen.getByRole('combobox', { name: 'Joint style' }) as HTMLSelectElement).value).toBe('tabs');
    // Left blank, the shoulder follows the edge: 10 mm, or a quarter of a short edge.
    expect(screen.getByRole('textbox', { name: 'Shoulder' })).toHaveAttribute('placeholder', 'Auto');
    fireEvent.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() =>
      expect(onSave).toHaveBeenCalledWith(
        expect.objectContaining({
          tools: [shelf.id],
          targets: ['side'],
          clearance: 0.1,
          joint: { style: 'tabs' },
          cornerRelief: expect.objectContaining({ diameter: expect.any(Number) }),
        })
      )
    );
  });

  it('starts a tenon into solid stock, and keeps typed sizes', async () => {
    const document = design(),
      shelf = document.parts[0]!;
    const onSave = vi.fn();
    const dialog = (pick: { partId: string; seq: number } | null) => (
      <JointDialog document={document} tool={shelf.id} pick={pick} onSave={onSave} onClose={() => {}} />
    );
    const view = render(dialog(null));
    view.rerender(dialog({ partId: 'leg', seq: 1 }));
    await waitFor(() => expect((screen.getByRole('combobox', { name: 'Joint style' }) as HTMLSelectElement).value).toBe('tenon'));
    fireEvent.change(screen.getByRole('textbox', { name: 'Length' }), { target: { value: '30' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Bone corners' }));
    fireEvent.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() =>
      expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ joint: { style: 'tenon', depth: 30 }, cornerRelief: null }))
    );
  });

  it('refuses a part on both sides and a fractional tab count', async () => {
    const document = design(),
      shelf = document.parts[0]!;
    const onSave = vi.fn();
    const step: CadPartCut = { id: 'j', tools: [shelf.id], targets: [shelf.id], clearance: 0.1, joint: { style: 'tabs' } };
    render(<JointDialog document={document} step={step} onSave={onSave} onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/both a tenon part and a mortise part/));
    cleanup();
    render(<JointDialog document={document} step={{ ...step, targets: ['side'] }} onSave={onSave} onClose={() => {}} />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Tabs' }), { target: { value: '1.5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/whole number of tabs/));
    expect(onSave).not.toHaveBeenCalled();
  });

  it('adds a Joint step to the design, and changes it in place', () => {
    const document = design(),
      shelf = document.parts[0]!;
    const change = { tools: [shelf.id], targets: ['side'], clearance: 0.1, joint: { style: 'tabs' as const }, cornerRelief: null };
    const added = withJoint(document, undefined, change);
    const step = added.partCuts![0]!;
    expect(step).toMatchObject({ tools: [shelf.id], targets: ['side'], joint: { style: 'tabs' }, cornerRelief: null });
    const changed = withJoint(added, step.id, { ...change, joint: { style: 'housed', housing: 4 } } as never);
    expect(changed.partCuts).toHaveLength(1);
    expect(changed.partCuts![0]!.joint).toEqual({ style: 'housed', housing: 4 });
  });
});
