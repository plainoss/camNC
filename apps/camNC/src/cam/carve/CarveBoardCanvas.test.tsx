import '@/style.css';
import { kDefaultVBit, placeItem, type CarvingItemV1, type CarvingV1 } from '@/cam/carving';
import type { useCarvingAssistant } from '@/cam/carvingAssistant/useCarvingAssistant';
import { carvingBounds } from '@/cam/carvingView';
import { settled } from '@/test/settled';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@vitest/browser/context';
import { useRef, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CarveBoardCanvas } from './CarveBoardCanvas';

afterEach(cleanup);

const rect = (x0: number, y0: number, x1: number, y1: number) => [
  [
    { x: x0, y: y0 },
    { x: x1, y: y0 },
    { x: x1, y: y1 },
    { x: x0, y: y1 },
  ],
];

const kBoard = { w: 300, h: 140 };

const stubAssistant = {
  open: false,
  replace: { on: false },
  target: { x: 150, y: 70, w: 60, h: 60 },
} as unknown as ReturnType<typeof useCarvingAssistant>;

function makeCarving(items: CarvingItemV1[]): CarvingV1 {
  return {
    items,
    maxDepth: 3,
    vBit: kDefaultVBit,
    clearWithFlat: false,
    region: items.flatMap(placeItem),
  };
}

function CanvasHarness({
  initialItems,
  onUpdateSpy,
}: {
  initialItems: CarvingItemV1[];
  onUpdateSpy?: (id: string, change: Partial<CarvingItemV1>) => void;
}) {
  const [carving, setCarving] = useState(() => makeCarving(initialItems));
  const [selectedId, setSelectedId] = useState<string | null>(initialItems[0]?.id ?? null);
  const [inlineId, setInlineId] = useState<string | null>(null);
  const [dragged, setDragged] = useState<CarvingItemV1 | null>(null);
  const [resized, setResized] = useState<{ w: number; h: number; from: { w: number; h: number } } | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const pressedRef = useRef<string | null>(null);
  const flushDraft = useRef<(() => void) | null>(null);
  const cancelRef = useRef<(() => void) | null>(null);
  const editing = carving.items.find(item => item.id === selectedId);

  return (
    <div className="flex h-[500px] w-[800px]">
      <CarveBoardCanvas
        carving={carving}
        size={kBoard}
        resized={resized}
        onResizedChange={setResized}
        selectedId={selectedId}
        inlineId={inlineId}
        onInlineIdChange={setInlineId}
        dragged={dragged}
        onDraggedChange={setDragged}
        editing={editing}
        artResets={{}}
        svgRef={svgRef}
        pressedRef={pressedRef}
        flushDraft={flushDraft}
        cancelRef={cancelRef}
        assistant={stubAssistant}
        onSelect={setSelectedId}
        onChooseSvg={() => {}}
        onRedraw={async () => {}}
        onUpdateItem={(id, change) => {
          onUpdateSpy?.(id, change);
          setCarving(prev => makeCarving(prev.items.map(item => (item.id === id ? { ...item, ...change } : item))));
        }}
        onDeleteItem={id => setCarving(prev => makeCarving(prev.items.filter(item => item.id !== id)))}
        onSaveCarving={setCarving}
        onSetBoard={() => {}}
      />
    </div>
  );
}

const clientAt = (svg: SVGSVGElement, x: number, y: number) => {
  const pt = new DOMPoint(x, kBoard.h - y).matrixTransform(svg.getScreenCTM()!);
  return { clientX: pt.x, clientY: pt.y, pointerId: 1, button: 0 };
};

describe('CarveBoardCanvas', () => {
  it('snaps to board center with dashed SVG line guides, honors Shift bypass, and clears guides on end or cancel', async () => {
    const onUpdateSpy = vi.fn();
    const item: CarvingItemV1 = {
      id: 'item-1',
      art: { kind: 'svg', svg: '<svg/>', fileName: 'logo.svg' },
      height: 20,
      x: 80,
      y: 40,
      rotation: 0,
      outline: rect(-20, -10, 20, 10),
    };
    render(<CanvasHarness initialItems={[item]} onUpdateSpy={onUpdateSpy} />);
    await settled();

    const path = screen.getByTestId('carving-item');
    const svg = path.closest('svg') as unknown as SVGSVGElement;

    // Drag within 4 mm of X center only (raw target (152, 40) -> snaps X to 150, Y stays 40).
    fireEvent.pointerDown(path, clientAt(svg, 80, 40));
    fireEvent.pointerMove(svg, clientAt(svg, 152, 40));
    const guideX = screen.getByTestId('carve-guide-x');
    expect(guideX.tagName.toLowerCase()).toBe('line');
    expect(guideX.getAttribute('x1')).toBe('150');
    expect(guideX.getAttribute('x2')).toBe('150');
    expect(screen.queryByTestId('carve-guide-y')).toBeNull();
    // Board <rect> remains the first rect in SVG.
    expect(svg.querySelector('rect')?.getAttribute('width')).toBe('300');

    // Drag within 4 mm of both X and Y center.
    fireEvent.pointerMove(svg, clientAt(svg, 152, 72));
    expect(screen.getByTestId('carve-guide-x')).toBeTruthy();
    const guideY = screen.getByTestId('carve-guide-y');
    expect(guideY.tagName.toLowerCase()).toBe('line');
    expect(guideY.getAttribute('y1')).toBe('70');
    expect(guideY.getAttribute('y2')).toBe('70');

    // Holding Shift disables snapping and hides guides.
    fireEvent.pointerMove(svg, { ...clientAt(svg, 152, 72), shiftKey: true });
    expect(screen.queryByTestId('carve-guide-x')).toBeNull();
    expect(screen.queryByTestId('carve-guide-y')).toBeNull();

    // Releasing Shift snaps again; pointerUp commits snapped coordinates and clears guides.
    fireEvent.pointerMove(svg, { ...clientAt(svg, 152, 72), shiftKey: false });
    expect(screen.getByTestId('carve-guide-x')).toBeTruthy();
    expect(screen.getByTestId('carve-guide-y')).toBeTruthy();
    fireEvent.pointerUp(svg, clientAt(svg, 152, 72));
    await settled();

    expect(screen.queryByTestId('carve-guide-x')).toBeNull();
    expect(screen.queryByTestId('carve-guide-y')).toBeNull();
    expect(onUpdateSpy).toHaveBeenCalledTimes(1);
    const [updatedId, updatedChange] = onUpdateSpy.mock.calls[0] as [string, { x: number; y: number; rotation: number }];
    expect(updatedId).toBe('item-1');
    expect(updatedChange.x).toBeCloseTo(150, 6);
    expect(updatedChange.y).toBeCloseTo(70, 6);
    expect(updatedChange.rotation).toBe(0);

    // Cancelling a snapped drag clears guides and does not commit.
    onUpdateSpy.mockClear();
    fireEvent.pointerDown(screen.getByTestId('carving-item'), clientAt(svg, 150, 70));
    fireEvent.pointerMove(svg, clientAt(svg, 151, 71));
    expect(screen.getByTestId('carve-guide-x')).toBeTruthy();
    fireEvent.pointerCancel(svg, clientAt(svg, 151, 71));
    await settled();
    expect(screen.queryByTestId('carve-guide-x')).toBeNull();
    expect(screen.queryByTestId('carve-guide-y')).toBeNull();
    expect(onUpdateSpy).not.toHaveBeenCalled();
  });

  it('shows non-blocking overhang pill and red selection stroke when an item extends outside the board', async () => {
    const item: CarvingItemV1 = {
      id: 'item-1',
      art: { kind: 'svg', svg: '<svg/>', fileName: 'wide.svg' },
      height: 20,
      x: 150,
      y: 70,
      rotation: 0,
      outline: rect(-30, -10, 30, 10),
    };
    render(<CanvasHarness initialItems={[item]} />);
    await settled();

    expect(screen.queryByTestId('carve-overhang-warning')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();

    const path = screen.getByTestId('carving-item');
    const svg = path.closest('svg') as unknown as SVGSVGElement;

    // Drag to x = 20 (box x0 = -10 < 0): overhangs during drag before release.
    fireEvent.pointerDown(path, clientAt(svg, 150, 70));
    fireEvent.pointerMove(svg, clientAt(svg, 20, 70));
    const pill = screen.getByTestId('carve-overhang-warning');
    expect(pill.textContent).toBe('Artwork extends outside board');
    expect(pill.getAttribute('role')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(pill.className).toContain('left-16');
    expect(pill.className).toContain('bottom-3');
    expect(svg.querySelector('[data-overhang="true"]')).toBeTruthy();

    // Release keeps overhang indicator until dragged back onto the board.
    fireEvent.pointerUp(svg, clientAt(svg, 20, 70));
    await settled();
    expect(screen.getByTestId('carve-overhang-warning')).toBeTruthy();

    fireEvent.pointerDown(screen.getByTestId('carving-item'), clientAt(svg, 20, 70));
    fireEvent.pointerMove(svg, clientAt(svg, 100, 70));
    fireEvent.pointerUp(svg, clientAt(svg, 100, 70));
    await settled();
    expect(screen.queryByTestId('carve-overhang-warning')).toBeNull();
    expect(svg.querySelector('[data-overhang="true"]')).toBeNull();
  });

  it('centers horizontally and vertically from the SelectionBar menu', async () => {
    const onUpdateSpy = vi.fn();
    const item: CarvingItemV1 = {
      id: 'item-1',
      art: { kind: 'svg', svg: '<svg/>', fileName: 'offcenter.svg' },
      height: 20,
      x: 50,
      y: 35,
      rotation: 30,
      outline: rect(0, -5, 40, 15),
    };
    render(<CanvasHarness initialItems={[item]} onUpdateSpy={onUpdateSpy} />);
    await settled();

    const more = () => screen.getByRole('button', { name: 'More' });

    await userEvent.click(more());
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Centre horizontally' }));
    await waitFor(() => expect(onUpdateSpy).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      expect(more()).toHaveAttribute('aria-expanded', 'false');
      expect(more()).toHaveAttribute('data-state', 'closed');
      expect(screen.queryByRole('menu')).toBeNull();
    });
    await settled();
    const afterX = onUpdateSpy.mock.calls[0][1] as { x: number; y: number };
    expect(afterX.y).toBe(35);
    const boxAfterX = carvingBounds(placeItem({ ...item, ...afterX }))!;
    expect((boxAfterX.x0 + boxAfterX.x1) / 2).toBeCloseTo(kBoard.w / 2, 5);

    await userEvent.click(more());
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Centre vertically' }));
    await waitFor(() => expect(onUpdateSpy).toHaveBeenCalledTimes(2));
    await waitFor(() => {
      expect(more()).toHaveAttribute('aria-expanded', 'false');
      expect(more()).toHaveAttribute('data-state', 'closed');
      expect(screen.queryByRole('menu')).toBeNull();
    });
    await settled();
    const afterY = onUpdateSpy.mock.calls[1][1] as { x: number; y: number };
    expect(afterY.x).toBeCloseTo(afterX.x, 5);
    const boxAfterY = carvingBounds(placeItem({ ...item, ...afterY }))!;
    expect((boxAfterY.y0 + boxAfterY.y1) / 2).toBeCloseTo(kBoard.h / 2, 5);
  });
});
