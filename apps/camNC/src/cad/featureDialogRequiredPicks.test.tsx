import { cadVariableScope, createCadPart, createPlateDocument, type CadDocument, type CadDrawnOn } from '@wbcnc/cad';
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
