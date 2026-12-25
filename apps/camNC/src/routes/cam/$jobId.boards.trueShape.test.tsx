import { getJob } from '@/cam/jobDb';
import { settled } from '@/test/settled';
import { addRectangle, createCadPart, createPlateDocument, type CadDocument } from '@wbcnc/cad';
import { normalizeAngleDeg } from '@wbcnc/cam/nest';
import { QueryClient } from '@tanstack/react-query';
import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import { userEvent } from '@vitest/browser/context';
import { describe, expect, it } from 'vitest';
import { clientOf, drawing, openDesignBoards, openMenu, partIn, showAll } from './boardsTestFixture';

function frameWithChildDocument(): CadDocument {
  const doc = createPlateDocument({ name: 'Frame and child', width: 240, height: 240, thickness: 18 });
  const frame = doc.parts[0]!;
  frame.name = 'Frame';
  frame.sketch = addRectangle(frame.sketch, { x: 40, y: 40, width: 160, height: 160 });

  const child = createCadPart('Child', 18);
  child.sketch = addRectangle(child.sketch, { x: 0, y: 0, width: 60, height: 40 });
  return { ...doc, parts: [frame, child] };
}

function singlePlateDocument(): CadDocument {
  const doc = createPlateDocument({ name: 'Fitted plate', width: 220, height: 100, thickness: 18 });
  doc.parts[0]!.name = 'Rail';
  return doc;
}

function twoRectPartsDocument(): CadDocument {
  const doc = createPlateDocument({ name: 'Rotation board', width: 220, height: 100, thickness: 18 });
  doc.parts[0]!.name = 'Rail';
  const side = createCadPart('Block', 18);
  side.sketch = addRectangle(side.sketch, { x: 0, y: 0, width: 140, height: 80 });
  return { ...doc, parts: [doc.parts[0]!, side] };
}

const savedBoard = async (jobId: string, name = 'A') => (await getJob(jobId))!.boards!.find(b => b.name === name)!;

describe('CAM boards true-shape nesting UI', () => {
  it('configures rotation policy and gates "Nest inside cutouts" on tape/retention in LayoutPanel', async () => {
    const client = new QueryClient();
    const job = await openDesignBoards(frameWithChildDocument(), client);
    await settled({ timeout: 60_000 });

    showAll();
    await settled({ timeout: 20_000 });

    // Rotation selector defaults to grain ("0° / 180° (Grain)") and lists all 4 policies
    const rotationTrigger = screen.getByRole('combobox', { name: 'Part rotation' });
    expect(rotationTrigger.textContent).toContain('0° / 180° (Grain)');

    fireEvent.pointerDown(rotationTrigger, { button: 0, ctrlKey: false, pointerType: 'mouse' });
    for (const label of ['0° / 180° (Grain)', '90° steps', '45° steps', 'Locked (0°)']) {
      expect(await screen.findByRole('option', { name: label })).toBeTruthy();
    }
    fireEvent.click(screen.getByRole('option', { name: '45° steps' }));
    await settled({ timeout: 20_000 });
    expect((await savedBoard(job.id)).rotation).toBe('free');
    expect(screen.getByRole('combobox', { name: 'Part rotation' }).textContent).toContain('45° steps');

    fireEvent.pointerDown(screen.getByRole('combobox', { name: 'Part rotation' }), { button: 0, ctrlKey: false, pointerType: 'mouse' });
    fireEvent.click(await screen.findByRole('option', { name: '90° steps' }));
    await settled({ timeout: 20_000 });
    expect((await savedBoard(job.id)).rotation).toBe('cardinal');

    fireEvent.pointerDown(screen.getByRole('combobox', { name: 'Part rotation' }), { button: 0, ctrlKey: false, pointerType: 'mouse' });
    fireEvent.click(await screen.findByRole('option', { name: 'Locked (0°)' }));
    await settled({ timeout: 20_000 });
    expect((await savedBoard(job.id)).rotation).toBe('none');

    // Untaped tabs board: "Nest inside cutouts" is disabled with warning text
    const inHoleCheckbox = screen.getByRole('checkbox', { name: 'Nest inside cutouts' }) as HTMLInputElement;
    expect(inHoleCheckbox.disabled).toBe(true);
    expect(inHoleCheckbox.checked).toBe(false);
    expect(screen.getByText(/Requires tape under the board/)).toBeTruthy();

    // Tape the board via the Board inspector -> "Nest inside cutouts" becomes enabled & active
    fireEvent.click(drawing('A'));
    await settled({ timeout: 20_000 });
    fireEvent.click(screen.getByRole('checkbox', { name: /Tape under the board/ }));
    await settled({ timeout: 20_000 });
    expect((await savedBoard(job.id)).taped).toBe(true);

    showAll();
    await settled({ timeout: 20_000 });
    const enabledCheckbox = screen.getByRole('checkbox', { name: 'Nest inside cutouts' }) as HTMLInputElement;
    expect(enabledCheckbox.disabled).toBe(false);
    expect(enabledCheckbox.checked).toBe(true);
    expect(screen.queryByText(/Requires tape under the board/)).toBeNull();

    // Toggling it off disables in-hole packing and persists allowInHole: false
    fireEvent.click(enabledCheckbox);
    await settled({ timeout: 20_000 });
    expect((await savedBoard(job.id)).allowInHole).toBe(false);
    expect(drawing('A').querySelector('[data-in-hole]')).toBeNull();

    // Toggling it back on re-enables in-hole packing
    fireEvent.click(screen.getByRole('checkbox', { name: 'Nest inside cutouts' }));
    await settled({ timeout: 20_000 });
    expect((await savedBoard(job.id)).allowInHole).toBeUndefined();
    expect(drawing('A').querySelector('[data-in-hole]')).toBeTruthy();
  }, 90_000);

  it('rotates via PartMenu Flip 180° + Rotate 90° on a fitted board and with R / Shift+R during drag', async () => {
    const client = new QueryClient();
    const job = await openDesignBoards(singlePlateDocument(), client);
    await settled({ timeout: 60_000 });

    // Confirm board starts fitted (220 x 100 part -> ~234 x 114 fitted board)
    expect((await savedBoard(job.id)).size).toEqual({ fit: true });

    // 1) PartMenu "Flip 180°" and "Rotate 90°" directly on a fitted board (triggers fitted-board growth)
    const railId = (await savedBoard(job.id)).items[0]!;
    await openMenu('A', 'Rail');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Flip 180°' }));
    await settled({ timeout: 20_000 });
    const afterFlip = await savedBoard(job.id);
    expect(normalizeAngleDeg(afterFlip.layout!.at[railId]!.angleDeg, afterFlip.layout!.at[railId]!.rotated)).toBe(180);

    await openMenu('A', 'Rail');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Rotate 90°' }));
    await settled({ timeout: 20_000 });
    const afterRot90 = await savedBoard(job.id);
    expect(normalizeAngleDeg(afterRot90.layout!.at[railId]!.angleDeg, afterRot90.layout!.at[railId]!.rotated)).toBe(270);
    expect(afterRot90.layout!.at[railId]!.rotated).toBe(true);
    expect(afterRot90.layout!.h).toBeGreaterThanOrEqual(220);

    // 2) R and Shift+R during drag on a fixed sheet with rotation: 'free'
    cleanup();
    const client2 = new QueryClient();
    const job2 = await openDesignBoards(twoRectPartsDocument(), client2);
    await settled({ timeout: 60_000 });

    showAll();
    await settled({ timeout: 20_000 });
    fireEvent.pointerDown(screen.getByRole('combobox', { name: 'Part rotation' }), { button: 0, ctrlKey: false, pointerType: 'mouse' });
    fireEvent.click(await screen.findByRole('option', { name: '45° steps' }));
    await settled({ timeout: 20_000 });

    fireEvent.click(drawing('A'));
    await settled({ timeout: 20_000 });
    for (const [id, val] of [
      ['board-w', '600'],
      ['board-h', '500'],
    ] as const) {
      const input = document.getElementById(id) as HTMLInputElement;
      fireEvent.change(input, { target: { value: val } });
      fireEvent.blur(input);
      await settled({ timeout: 20_000 });
    }

    const blockEl = partIn('A', 'Block');
    const blockItemId = blockEl.getAttribute('data-item')!;
    const box = (blockEl as unknown as SVGGElement).getBBox();
    fireEvent.pointerDown(blockEl, { ...clientOf('A', box.x + 15, box.y + 15), button: 0 });
    const to = clientOf('A', 380, 260);
    fireEvent.pointerMove(window, to);
    expect(document.querySelector('[data-drag-ghost]')).toBeTruthy();

    // R steps +45° when board rotation is 'free'
    fireEvent.keyDown(window, { key: 'r' });
    // Shift+R flips +180° -> total 225°
    fireEvent.keyDown(window, { key: 'R', shiftKey: true });
    fireEvent.pointerUp(window, to);
    await settled({ timeout: 20_000 });

    const afterDrag = await savedBoard(job2.id);
    const blockPos = afterDrag.layout!.at[blockItemId]!;
    expect(normalizeAngleDeg(blockPos.angleDeg, blockPos.rotated)).toBe(225);
  }, 120_000);

  it('renders frame cutouts with evenodd fillRule and keeps in-hole child visible and clickable on top', async () => {
    const client = new QueryClient();
    const job = await openDesignBoards(frameWithChildDocument(), client);
    await settled({ timeout: 60_000 });

    // Enable tape and re-layout so the child nests inside the frame's cutout
    fireEvent.click(screen.getByRole('checkbox', { name: /Tape under the board/ }));
    await settled({ timeout: 20_000 });
    fireEvent.click(screen.getByRole('button', { name: 'Tighten layout' }));
    await settled({ timeout: 20_000 });

    const board = await savedBoard(job.id);
    const boardDrawing = drawing('A');
    const frameGroup = boardDrawing.querySelector<SVGGElement>('[data-part="Frame"]')!;
    const childGroup = boardDrawing.querySelector<SVGGElement>('[data-part="Child"]')!;
    const frameItemId = frameGroup.getAttribute('data-item')!;
    const childItemId = childGroup.getAttribute('data-item')!;

    expect(board.layout?.at[childItemId]?.inHoleOf).toBe(frameItemId);
    expect(childGroup.getAttribute('data-in-hole')).toBe(frameItemId);

    // Frame outer+hole path uses fill-rule="evenodd" so the cutout is genuinely transparent
    const framePath = frameGroup.querySelector('path')!;
    expect(framePath.getAttribute('fill-rule')).toBe('evenodd');

    // In-hole child renders AFTER parent frame in DOM order so it paints and receives pointer events on top
    const allPartGroups = [...boardDrawing.querySelectorAll('[data-item]')];
    expect(allPartGroups.indexOf(childGroup)).toBeGreaterThan(allPartGroups.indexOf(frameGroup));

    // Hit-test at the child's center hits the child, not the enclosing parent frame
    const childRect = childGroup.getBoundingClientRect();
    const cx = childRect.left + childRect.width / 2;
    const cy = childRect.top + childRect.height / 2;
    const hit = document.elementFromPoint(cx, cy);
    expect(hit?.closest('[data-item]')).toBe(childGroup);

    // Clicking the child inside the frame's cutout opens/focuses the child's own ⋯ menu
    await userEvent.click(childGroup);
    await settled({ timeout: 10_000 });
    expect(within(boardDrawing).getByRole('button', { name: 'Child menu' })).toBeTruthy();
  }, 90_000);
});
