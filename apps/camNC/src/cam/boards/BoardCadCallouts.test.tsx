import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BoardNest, PartInstance } from '../boards';
import { BoardCadCallouts } from './BoardCadCallouts';

afterEach(cleanup);

const insts: PartInstance[] = [
  { id: 'p1', partId: 'p1', name: 'Shelf 1', size: [90, 120, 18], thickness: 18 },
  { id: 'p2', partId: 'p2', name: 'Shelf 2', size: [90, 120, 18], thickness: 18 },
];

const nestTwo: BoardNest = {
  board: { w: 240, h: 160 },
  placements: [
    { id: 'p1', x: 8, y: 20, rotated: false },
    { id: 'p2', x: 108, y: 20, rotated: false },
  ],
  unplaced: [],
  yield: 0.56,
  gap: 10,
  margin: 8,
  bit: 6,
  holds: [],
  stickout: 30,
  nutAbove: 10,
};

describe('BoardCadCallouts', () => {
  it('renders plain CAD-style edge and gap callouts even when board width on screen is under 240 px', () => {
    // 240 mm * 0.5 px/mm = 120 px on screen (well below old 240 px compact threshold).
    render(
      <BoardCadCallouts
        boardName="B"
        nest={nestTwo}
        instances={insts}
        pxPerMm={0.5}
        padPx={25}
        bit={6}
        overflow={false}
        selected={false}
        onSelectBoard={() => {}}
        onMargin={() => {}}
        onGap={() => {}}
      />
    );
    expect(screen.getByRole('button', { name: 'Edit Board B edge margin (8 mm)' })).toBeTruthy();
    expect(screen.getByText('edge 8 mm')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Edit Board B part gap (10 mm)' })).toBeTruthy();
    expect(screen.getByText('gap 10')).toBeTruthy();
  });

  it('opens inline editors on click, supports comma decimals, Escape cancel, and selects board', () => {
    const onSelectBoard = vi.fn();
    const onMargin = vi.fn();
    const onGap = vi.fn();
    render(
      <BoardCadCallouts
        boardName="A"
        nest={{ ...nestTwo, board: { w: 90, h: 90 }, placements: [], unplaced: ['p1'] }}
        instances={insts}
        pxPerMm={1}
        padPx={50}
        bit={6}
        overflow
        selected
        onSelectBoard={onSelectBoard}
        onMargin={onMargin}
        onGap={onGap}
      />
    );
    // Single/no placed parts: edge callout present, gap callout omitted.
    expect(screen.queryByRole('button', { name: /part gap/ })).toBeNull();
    const overflowPill = screen.getByRole('button', { name: 'Edit Board A edge margin (8 mm)' }).querySelector('rect')!;
    expect(overflowPill.getAttribute('class')).toContain('group-focus-visible/dim:stroke-[2.5]');
    expect(overflowPill.getAttribute('class')).not.toContain('fill-destructive/25');
    fireEvent.click(screen.getByRole('button', { name: 'Edit Board A edge margin (8 mm)' }));
    expect(onSelectBoard).toHaveBeenCalledTimes(1);
    const input = screen.getByLabelText('Edit edge margin') as HTMLInputElement;
    // Escape cancels without committing.
    fireEvent.change(input, { target: { value: '2' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onMargin).not.toHaveBeenCalled();

    // Empty input does not silently commit 0 mm.
    fireEvent.click(screen.getByRole('button', { name: 'Edit Board A edge margin (8 mm)' }));
    const emptyInput = screen.getByLabelText('Edit edge margin') as HTMLInputElement;
    fireEvent.change(emptyInput, { target: { value: '' } });
    fireEvent.blur(emptyInput);
    expect(onMargin).not.toHaveBeenCalled();

    // Unchanged value does not commit or dirty history / open spacing offer.
    fireEvent.click(screen.getByRole('button', { name: 'Edit Board A edge margin (8 mm)' }));
    const unchanged = screen.getByLabelText('Edit edge margin') as HTMLInputElement;
    fireEvent.keyDown(unchanged, { key: 'Enter' });
    expect(onMargin).not.toHaveBeenCalled();

    // Enter commits comma decimal.
    fireEvent.click(screen.getByRole('button', { name: 'Edit Board A edge margin (8 mm)' }));
    const input2 = screen.getByLabelText('Edit edge margin') as HTMLInputElement;
    fireEvent.change(input2, { target: { value: '4,5' } });
    fireEvent.keyDown(input2, { key: 'Enter' });
    expect(onMargin).toHaveBeenCalledWith(4.5);
  });

  it('opens gap callout editor with keyboard Enter and rejects values below bit diameter', () => {
    const onGap = vi.fn();
    render(
      <BoardCadCallouts
        boardName="B"
        nest={nestTwo}
        instances={insts}
        pxPerMm={1}
        padPx={50}
        bit={6}
        overflow={false}
        selected
        onSelectBoard={() => {}}
        onMargin={() => {}}
        onGap={onGap}
      />
    );
    fireEvent.keyDown(screen.getByRole('button', { name: 'Edit Board B part gap (10 mm)' }), { key: 'Enter' });
    const input = screen.getByLabelText('Edit part gap') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '3' } });
    fireEvent.blur(input);
    expect(onGap).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Edit Board B part gap (10 mm)' }));
    const input2 = screen.getByLabelText('Edit part gap') as HTMLInputElement;
    fireEvent.change(input2, { target: { value: '12' } });
    fireEvent.blur(input2);
    expect(onGap).toHaveBeenCalledWith(12);
  });

  it('handles zero margin and vertically stacked parts without crashing', () => {
    const stacked: BoardNest = {
      ...nestTwo,
      margin: 0,
      board: { w: 120, h: 280 },
      placements: [
        { id: 'p1', x: 10, y: 10, rotated: false },
        { id: 'p2', x: 10, y: 140, rotated: false },
      ],
    };
    render(
      <BoardCadCallouts
        boardName="C"
        nest={stacked}
        instances={insts}
        pxPerMm={0.8}
        padPx={40}
        bit={6}
        overflow={false}
        selected
        onSelectBoard={() => {}}
        onMargin={() => {}}
        onGap={() => {}}
      />
    );
    expect(screen.getByText('edge 0 mm')).toBeTruthy();
    expect(screen.getByText('gap 10')).toBeTruthy();
  });

  it('omits the gap callout instead of drawing an inverted line when parts are nested in-hole or non-facing', () => {
    const holeInsts: PartInstance[] = [
      { id: 'outer', partId: 'outer', name: 'Frame', size: [200, 200, 18], thickness: 18 },
      { id: 'inner', partId: 'inner', name: 'Plug', size: [50, 50, 18], thickness: 18 },
    ];
    const nestedInHole: BoardNest = {
      ...nestTwo,
      board: { w: 240, h: 240 },
      placements: [
        { id: 'outer', x: 20, y: 20, rotated: false },
        { id: 'inner', x: 95, y: 95, rotated: false, inHoleOf: 'outer' },
      ],
    };
    const { rerender } = render(
      <BoardCadCallouts
        boardName="A"
        nest={nestedInHole}
        instances={holeInsts}
        pxPerMm={1}
        padPx={40}
        bit={6}
        overflow={false}
        selected
        onSelectBoard={() => {}}
        onMargin={() => {}}
        onGap={() => {}}
      />
    );
    expect(screen.getByRole('button', { name: 'Edit Board A edge margin (8 mm)' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /part gap/ })).toBeNull();
    expect(document.querySelector('[data-cad-callout="gap"]')).toBeNull();

    // Diagonal parts whose projections don't overlap on either axis also have no facing gap.
    const diagonal: BoardNest = {
      ...nestTwo,
      board: { w: 300, h: 300 },
      placements: [
        { id: 'p1', x: 10, y: 10, rotated: false },
        { id: 'p2', x: 150, y: 160, rotated: false },
      ],
    };
    rerender(
      <BoardCadCallouts
        boardName="A"
        nest={diagonal}
        instances={insts}
        pxPerMm={1}
        padPx={40}
        bit={6}
        overflow={false}
        selected
        onSelectBoard={() => {}}
        onMargin={() => {}}
        onGap={() => {}}
      />
    );
    expect(document.querySelector('[data-cad-callout="gap"]')).toBeNull();
  });
});
