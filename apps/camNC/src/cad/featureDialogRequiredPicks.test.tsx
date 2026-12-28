import { addRectangle, cadVariableScope, createCadPart, createPlateDocument, type CadDocument, type CadDrawnOn } from '@wbcnc/cad';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BooleanDialog } from './BooleanDialog';
import { ChamferDialog } from './ChamferDialog';
import { DraftDialog } from './DraftDialog';
import { FilletDialog } from './FilletDialog';
import { LinearPatternDialog } from './LinearPatternDialog';
import { MateConnectorDialog } from './MateConnectorDialog';
import { MirrorDialog } from './MirrorDialog';
import { NewHoleDialog } from './NewHoleDialog';
import { PlaneDialog } from './PlaneDialog';
import { SplitDialog } from './SplitDialog';

afterEach(cleanup);

const design = (): CadDocument => {
  const document = createPlateDocument({ width: 100, height: 40, thickness: 10 });
  return { ...document, parts: [...document.parts, { ...createCadPart('Part 2', 30), id: 'two' }] };
};
const ok = () => screen.getByRole('button', { name: 'OK' });

describe('a new step dialog with nothing picked', () => {
  const props = { onSave: vi.fn(), onCancel: vi.fn() };
  const cases: [string, (document: CadDocument) => ReactElement, RegExp][] = [
    ['Draft', document => <DraftDialog document={document} pickPoint={() => {}} pickPlane={() => {}} {...props} />, /neutral plane/],
    ['Plane', document => <PlaneDialog document={document} pickPlane={() => {}} {...props} />, /plane or a face/],
    ['Mate connector', document => <MateConnectorDialog document={document} pickPoint={() => {}} {...props} />, /straight edge/],
    ['Boolean', document => <BooleanDialog document={document} onSave={vi.fn()} onClose={vi.fn()} />, /at least two parts/],
    [
      'Linear pattern',
      document => (
        <LinearPatternDialog
          document={document}
          part={document.parts[0]!}
          variables={cadVariableScope(document)}
          onChange={vi.fn()}
          onOk={vi.fn()}
          onCancel={vi.fn()}
          partPicks={{ pick: null, select: () => {} }}
        />
      ),
      /part to pattern/,
    ],
  ];
  it.each(cases)('%s keeps OK disabled and says what it needs', (_, dialog, reason) => {
    render(dialog(design()));
    expect(ok()).toBeDisabled();
    expect(ok().getAttribute('aria-description')).toMatch(reason);
  });

  it('Plane enables OK once a plane is picked', async () => {
    let picked: ((on: CadDrawnOn['on']) => void) | undefined;
    render(<PlaneDialog document={design()} pickPlane={callback => (picked = callback)} {...props} />);
    expect(ok()).toBeDisabled();
    act(() => picked!({ plane: 'top' }));
    await expect.poll(() => ok().hasAttribute('disabled')).toBe(false);
  });
});

describe('empty selection boxes', () => {
  it.each([
    [
      'Fillet',
      (document: CadDocument) => <FilletDialog document={document} onSave={vi.fn()} onCancel={vi.fn()} />,
      'Click edges or faces in the view',
    ],
    [
      'Chamfer',
      (document: CadDocument) => <ChamferDialog document={document} onSave={vi.fn()} onCancel={vi.fn()} />,
      'Click edges or faces in the view',
    ],
    [
      'Hole',
      (document: CadDocument) => <NewHoleDialog document={document} onSave={vi.fn()} onCancel={vi.fn()} />,
      'Click sketch points in the view',
    ],
  ])('%s says what to click', (_, dialog, hint) => {
    render(dialog(design()));
    const shown = screen.getByText(hint);
    expect(shown.className).toBe('cad-feature-hint');
  });

  it('Split says what to click in both boxes', () => {
    render(<SplitDialog document={design()} onSave={vi.fn()} onCancel={vi.fn()} />);
    expect(
      within(screen.getByRole('group', { name: 'Parts, surfaces, or curves to split' })).getByText(
        'Click a part in the view or the parts list'
      )
    ).toBeDefined();
    expect(within(screen.getByRole('group', { name: 'Entity to split with' })).getByText('Click a plane or face')).toBeDefined();
    expect(screen.getByRole('checkbox', { name: 'Keep both sides' })).toBeChecked();
    expect(screen.queryByRole('button', { name: 'Flip kept side' })).toBeNull();
  });

  it('Split toggles Keep both sides and Flip kept side without false miss warnings', async () => {
    const base = createPlateDocument({ width: 100, height: 40, thickness: 10 });
    const centered = {
      ...createCadPart('Part 1', 10),
      id: 'centered',
      drawnOn: { on: { plane: 'top' as const }, offset: 0 },
    };
    centered.sketch = addRectangle(centered.sketch, { x: -50, y: 0, width: 100, height: 40 });
    const doc: CadDocument = { ...base, parts: [centered] };
    const onSave = vi.fn();
    let pickedPlane: ((on: CadDrawnOn['on']) => void) | null = null;
    const { rerender } = render(
      <SplitDialog
        document={doc}
        pick={null}
        pickPlane={callback => {
          if (callback) pickedPlane = callback;
        }}
        onSave={onSave}
        onCancel={vi.fn()}
      />
    );
    rerender(
      <SplitDialog
        document={doc}
        pick={{ partId: centered.id, seq: 1 }}
        pickPlane={callback => {
          if (callback) pickedPlane = callback;
        }}
        onSave={onSave}
        onCancel={vi.fn()}
      />
    );
    act(() => pickedPlane!({ plane: 'right' }));
    const keepBoth = screen.getByRole('checkbox', { name: 'Keep both sides' });
    expect(keepBoth).toBeChecked();
    fireEvent.click(keepBoth);
    expect(keepBoth).not.toBeChecked();
    const flip = screen.getByRole('button', { name: 'Flip kept side' });
    expect(screen.queryByText('Selected entity does not split selected parts.')).toBeNull();

    fireEvent.click(flip);
    expect(screen.queryByText('Selected entity does not split selected parts.')).toBeNull();

    await expect.poll(() => ok().hasAttribute('disabled')).toBe(false);
    fireEvent.click(ok());
    await expect.poll(() => onSave.mock.calls.length).toBe(1);
    const savedDoc = onSave.mock.calls[0]![0] as CadDocument;
    expect(savedDoc.parts[0]!.split?.keep).toBe('far');

    cleanup();
    render(
      <SplitDialog document={savedDoc} partId={centered.id} splitId={savedDoc.parts[0]!.split!.id} onSave={vi.fn()} onCancel={vi.fn()} />
    );
    expect(screen.getByRole('checkbox', { name: 'Keep both sides' })).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Flip kept side' })).toBeDefined();
  });

  it('Mirror says what to click for its plane until one is picked', async () => {
    const document = design();
    let picked: ((on: CadDrawnOn['on']) => void) | null = null;
    render(
      <MirrorDialog
        document={document}
        partId={document.parts[0]!.id}
        pickPlane={callback => {
          if (callback) picked = callback;
        }}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />
    );
    const plane = screen.getByRole('button', { name: 'Mirror plane' });
    expect(within(plane).getByText('Click a plane or face').className).toBe('cad-feature-hint');
    fireEvent.click(plane);
    act(() => picked!({ plane: 'right' }));
    await expect.poll(() => plane.textContent).toContain('Right plane');
    expect(within(plane).queryByText('Click a plane or face')).toBeNull();
  });
});
