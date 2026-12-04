import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { addRectangle, createCadPart, createPlateDocument, type CadDocument } from '@wbcnc/cad';
import { afterEach, expect, it, vi } from 'vitest';
import { BooleanDialog } from './BooleanDialog';

afterEach(() => {
  cleanup();
  localStorage.clear();
});

function design(): CadDocument {
  const document = createPlateDocument({ width: 100, height: 40, thickness: 10 });
  document.parts[0]!.id = 'one';
  document.parts[0]!.drawnOn = { on: { plane: 'top' }, offset: 0 };
  // A second board overlapping the first, so a union of the two joins something.
  const two = { ...createCadPart('Part 2', 30), id: 'two', drawnOn: { on: { plane: 'top' as const }, offset: 0 } };
  two.sketch = addRectangle(two.sketch, { x: 50, y: 0, width: 100, height: 40 });
  return { ...document, parts: [...document.parts, two] };
}

it('opens on Union with nothing picked, joins the picked parts into the first, and accepts with Enter on a Parts list row', async () => {
  const onSave = vi.fn();
  const view = (pick: { partId: string; seq: number } | null) => (
    <BooleanDialog document={design()} pick={pick} onSave={onSave} onClose={() => {}} />
  );
  const { rerender } = render(view(null));
  expect(screen.getAllByRole('tab').map(tab => [tab.textContent, tab.getAttribute('aria-selected')])).toEqual([
    ['Union', 'true'],
    ['Subtract', 'false'],
    ['Intersect', 'false'],
  ]);
  const tools = screen.getByRole('group', { name: 'Tools' });
  expect(within(tools).getByText('Click parts in the view or the parts list')).toBeDefined();
  rerender(view({ partId: 'one', seq: 1 }));
  rerender(view({ partId: 'two', seq: 2 }));
  await waitFor(() => expect(within(tools).getAllByRole('listitem')).toHaveLength(2));
  const keep = screen.getByRole('checkbox', { name: 'Keep tools' }) as HTMLInputElement;
  expect(keep.checked).toBe(false);
  const row = document.createElement('ul');
  row.className = 'cad-part-list';
  row.innerHTML = '<li><button type="button" aria-pressed="false">Part 2</button></li>';
  document.body.append(row);
  fireEvent.keyDown(row.querySelector('button')!, { key: 'Enter' });
  row.remove();
  await waitFor(() => expect(onSave).toHaveBeenCalledWith({ operation: 'union', targets: ['one'], tools: ['two'], consumeTools: true }));
});

it('subtracts tools from targets, and intersects at least two parts', async () => {
  const onSave = vi.fn();
  const view = (pick: { partId: string; seq: number } | null) => (
    <BooleanDialog document={design()} pick={pick} onSave={onSave} onClose={() => {}} />
  );
  const { rerender } = render(view(null));
  fireEvent.click(screen.getByRole('tab', { name: 'Intersect' }));
  // OK waits for the parts, and says what it waits for.
  expect(screen.getByRole('button', { name: 'OK' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'OK' })).toHaveAttribute('aria-description', 'Pick at least two parts.');
  fireEvent.click(screen.getByRole('tab', { name: 'Subtract' }));
  fireEvent.click(screen.getByRole('group', { name: 'Targets' }));
  rerender(view({ partId: 'one', seq: 1 }));
  fireEvent.click(screen.getByRole('group', { name: 'Tools' }));
  rerender(view({ partId: 'two', seq: 2 }));
  fireEvent.click(screen.getByRole('checkbox', { name: 'Keep tools' }));
  fireEvent.click(screen.getByRole('button', { name: 'OK' }));
  // A Subtract leaves a clearance around its tools and bones for the planned bit, as a Joint does.
  await waitFor(() =>
    expect(onSave).toHaveBeenCalledWith({
      operation: 'subtract',
      targets: ['one'],
      tools: ['two'],
      consumeTools: undefined,
      clearance: 0.2,
      clearanceExpression: undefined,
      cornerRelief: { diameter: 3.175 },
    })
  );
});
