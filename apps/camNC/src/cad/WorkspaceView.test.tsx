import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createCadDocument, createPlateDocument, type CadDocument, type CadPart } from '@wbcnc/cad';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WorkspaceView from './WorkspaceView';

vi.mock('@/viewport/ModelViewport', () => import('./mockModelViewport'));

afterEach(cleanup);

const panel = (name: string): CadPart => ({ ...createPlateDocument({ width: 200, height: 100 }).parts[0]!, name });
function setup(document: CadDocument, selectedId: string | null = null) {
  const select = vi.fn(),
    open = vi.fn(),
    newPart = vi.fn();
  render(
    <div style={{ height: 500, display: 'flex' }}>
      <WorkspaceView document={document} selectedId={selectedId} onSelect={select} onOpen={open} onNewPart={newPart} />
    </div>
  );
  return { select, open, newPart };
}

describe('the design workspace', () => {
  it('animates the exploded button and lets the slider place parts manually', async () => {
    setup({ ...createCadDocument(), parts: [panel('Side'), panel('Shelf')] });
    expect(screen.queryByRole('slider', { name: 'Explosion amount' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Exploded' }));
    const slider = screen.getByRole('slider', { name: 'Explosion amount' }) as HTMLInputElement;
    // Other browser pages may throttle animation frames; wait for the visible playback endpoint.
    await waitFor(() => expect(slider.value).toBe('100'), { timeout: 10_000 });
    fireEvent.change(slider, { target: { value: '42' } });
    expect(slider.getAttribute('aria-valuetext')).toBe('42% exploded');
    fireEvent.change(slider, { target: { value: '0' } });
    expect(slider.value).toBe('0');
    fireEvent.click(screen.getByRole('button', { name: 'Laid flat' }));
    expect(screen.queryByRole('slider', { name: 'Explosion amount' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Laid flat' }).getAttribute('aria-pressed')).toBe('true');
  }, 20_000);

  it('shows every part, and opens the selected one', () => {
    const side = panel('Side');
    const { open } = setup({ ...createCadDocument(), parts: [side, panel('Shelf')] }, side.id);
    expect(screen.getByRole('status').textContent).toBe(
      'Click a part to select it, double-click to work on it. Right-drag to turn, middle-drag to pan.'
    );
    fireEvent.click(screen.getByRole('button', { name: 'Open Side' }));
    expect(open).toHaveBeenCalledWith(side.id);
  });

  it('says which parts take up the same space', () => {
    const at = (z: number) => ({
      position: [0, 0, z] as [number, number, number],
      rotation: [0, 0, 0, 1] as [number, number, number, number],
    });
    setup({
      ...createCadDocument(),
      parts: [
        { ...panel('Bottom'), placement: at(0) },
        { ...panel('Shelf'), placement: at(9) },
      ],
    });
    expect(screen.getByRole('status').textContent).toBe('Bottom and Shelf take up the same space.');
  });

  it('names the parts it can’t show', () => {
    setup({ ...createCadDocument(), parts: [{ ...panel('Broken'), sketch: { id: 's', entities: [], constraints: [] } }, panel('Shelf')] });
    expect(screen.getByRole('status').textContent).toMatch(/^Not shown: Broken/);
  });

  it('asks for a plane or a face for a new part in the view, with no plane buttons, and Escape stops asking', () => {
    const { newPart } = setup({ ...createCadDocument(), parts: [panel('Side')] });
    fireEvent.click(screen.getByRole('button', { name: 'New part' }));
    expect(screen.getByRole('status').textContent).toBe('Click the face of a part to draw the new part on, or pick a plane. Esc cancels.');
    // The planes are picked where they are in the view, as the reference shows them.
    expect(screen.queryByRole('button', { name: /plane/i })).toBeNull();
    fireEvent.keyDown(screen.getByTestId('workspace-3d'), { key: 'Escape' });
    expect(screen.getByRole('button', { name: 'New part' }).getAttribute('aria-pressed')).toBe('false');
    expect(newPart).not.toHaveBeenCalled();
  });

  it('starts a Subtract once there are two parts', () => {
    const cut = vi.fn();
    render(
      <div style={{ height: 500, display: 'flex' }}>
        <WorkspaceView
          document={{ ...createCadDocument(), parts: [panel('Side'), panel('Back')] }}
          selectedId={null}
          onSelect={() => {}}
          onOpen={() => {}}
          onSubtract={cut}
        />
      </div>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Subtract' }));
    expect(cut).toHaveBeenCalled();
  });
});
