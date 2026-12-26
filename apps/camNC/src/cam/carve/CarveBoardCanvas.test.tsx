import '@/style.css';
import { kCutoutSelection } from '@/cam/CarvingCutout';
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
  onDeleteSpy,
  onSaveSpy,
  onSelectSpy,
  onFlushSpy,
  initialSelectedId,
  initialInlineId,
  editingOverride,
  assistantOverride,
}: {
  initialItems: CarvingItemV1[];
  onUpdateSpy?: (id: string, change: Partial<CarvingItemV1>) => void;
  onDeleteSpy?: (id: string) => void;
  onSaveSpy?: (next: CarvingV1) => void;
  onSelectSpy?: (id: string | null) => void;
  onFlushSpy?: () => void;
  initialSelectedId?: string | null;
  initialInlineId?: string | null;
  editingOverride?: CarvingItemV1;
  assistantOverride?: ReturnType<typeof useCarvingAssistant>;
}) {
  const [carving, setCarving] = useState(() => makeCarving(initialItems));
  const [selectedId, setSelectedId] = useState<string | null>(
    initialSelectedId !== undefined ? initialSelectedId : (initialItems[0]?.id ?? null)
  );
  const [inlineId, setInlineId] = useState<string | null>(initialInlineId ?? null);
  const [dragged, setDragged] = useState<CarvingItemV1 | null>(null);
  const [resized, setResized] = useState<{ w: number; h: number; from: { w: number; h: number } } | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const pressedRef = useRef<string | null>(null);
  const flushDraft = useRef<(() => void) | null>(onFlushSpy ?? null);
  const cancelRef = useRef<(() => void) | null>(null);
  const editing = editingOverride ?? carving.items.find(item => item.id === selectedId);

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
        assistant={assistantOverride ?? stubAssistant}
        onSelect={id => {
          onSelectSpy?.(id);
          setSelectedId(id);
        }}
        onChooseSvg={() => {}}
        onRedraw={async () => {}}
        onUpdateItem={(id, change) => {
          onUpdateSpy?.(id, change);
          setCarving(prev => makeCarving(prev.items.map(item => (item.id === id ? { ...item, ...change } : item))));
        }}
        onDeleteItem={id => {
          onDeleteSpy?.(id);
          setCarving(prev => makeCarving(prev.items.filter(item => item.id !== id)));
        }}
        onSaveCarving={next => {
          onSaveSpy?.(next);
          setCarving(next);
        }}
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

  const makeAsymItem = (overrides: Partial<CarvingItemV1> = {}): CarvingItemV1 => ({
    id: 'item-1',
    art: { kind: 'svg', svg: '<svg/>', fileName: 'asym.svg' },
    height: 20,
    x: 150,
    y: 70,
    rotation: 0,
    // Asymmetric outline so flipX/flipY visibly changes hit-box bounds and SelectionBar anchor.
    outline: rect(-5, 0, 25, 20),
    generated: {
      assetId: 'asset-1',
      sourceSvg: '<svg/>',
      prompt: 'asym',
      summary: 'Asym',
      detail: 'balanced',
      width: 30,
      height: 20,
      checkedFor: 'k',
    },
    ...overrides,
  });

  const waitForMoreMenuClosed = async (more: () => HTMLElement) => {
    await waitFor(() => {
      expect(more()).toHaveAttribute('aria-expanded', 'false');
      expect(more()).toHaveAttribute('data-state', 'closed');
      expect(screen.queryByRole('menu')).toBeNull();
    });
    await settled();
  };

  it('flips items horizontally from SelectionBar menu while keeping hit-box mirrored and clearing flipX cleanly', async () => {
    const onUpdateSpy = vi.fn();
    const onFlushSpy = vi.fn();
    render(<CanvasHarness initialItems={[makeAsymItem()]} onUpdateSpy={onUpdateSpy} onFlushSpy={onFlushSpy} />);
    await settled();

    const hitRect = () => screen.getByTestId('carving-item-box');
    const more = () => screen.getByRole('button', { name: 'More' });

    // Initial hit-box: x in [-5, 25], y in [-20, 0] in SVG Y-down coords.
    expect(Number(hitRect().getAttribute('x'))).toBeCloseTo(-5, 5);
    expect(Number(hitRect().getAttribute('y'))).toBeCloseTo(-20, 5);

    // Flip horizontally: mirrors x to [-25, 5].
    await userEvent.click(more());
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Flip horizontally' }));
    await waitFor(() => expect(onUpdateSpy).toHaveBeenCalledTimes(1));
    await waitForMoreMenuClosed(more);
    expect(onFlushSpy).toHaveBeenCalled();
    expect(onUpdateSpy.mock.calls[0]![1]).toEqual({ flipX: true });
    expect(Number(hitRect().getAttribute('x'))).toBeCloseTo(-25, 5);
    expect(Number(hitRect().getAttribute('y'))).toBeCloseTo(-20, 5);

    // Flip horizontally again clears flipX (omitted / undefined) and restores x to [-5, 25].
    await userEvent.click(more());
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Flip horizontally' }));
    await waitFor(() => expect(onUpdateSpy).toHaveBeenCalledTimes(2));
    await waitForMoreMenuClosed(more);
    expect(onUpdateSpy.mock.calls[1]![1]).toEqual({ flipX: undefined });
    expect(Number(hitRect().getAttribute('x'))).toBeCloseTo(-5, 5);
  });

  it('flips items vertically from SelectionBar menu while keeping hit-box and SelectionBar anchor mirrored cleanly', async () => {
    const onUpdateSpy = vi.fn();
    const onFlushSpy = vi.fn();
    render(<CanvasHarness initialItems={[makeAsymItem({ flipX: true })]} onUpdateSpy={onUpdateSpy} onFlushSpy={onFlushSpy} />);
    await settled();

    const hitRect = () => screen.getByTestId('carving-item-box');
    const bar = () => screen.getByRole('toolbar', { name: 'asym.svg' });
    const more = () => screen.getByRole('button', { name: 'More' });

    expect(Number(hitRect().getAttribute('x'))).toBeCloseTo(-25, 5);
    expect(Number(hitRect().getAttribute('y'))).toBeCloseTo(-20, 5);

    // Flip vertically with flipX active: mirrors y so local [0, 20] becomes [-20, 0] -> SVG Y-down y is 0.
    // SelectionBar MUST remain ABOVE the combined flipX + flipY mirrored item (bar bottom <= item top in screen pixels).
    await userEvent.click(more());
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Flip vertically' }));
    await waitFor(() => expect(onUpdateSpy).toHaveBeenCalledTimes(1));
    await waitForMoreMenuClosed(more);
    expect(onFlushSpy).toHaveBeenCalled();
    expect(onUpdateSpy.mock.calls[0]![1]).toEqual({ flipY: true });
    expect(Number(hitRect().getAttribute('x'))).toBeCloseTo(-25, 5);
    expect(Number(hitRect().getAttribute('y'))).toBeCloseTo(0, 5);
    const barRect = bar().getBoundingClientRect();
    const itemScreenRect = screen.getByTestId('carving-item').getBoundingClientRect();
    expect(barRect.bottom).toBeLessThanOrEqual(itemScreenRect.top + 1);
  });

  it('duplicates items from SelectionBar menu without generated metadata while preserving flipY and omitting cleared flipX', async () => {
    const onSaveSpy = vi.fn();
    const onSelectSpy = vi.fn();
    const onFlushSpy = vi.fn();
    render(
      <CanvasHarness
        initialItems={[makeAsymItem({ flipX: undefined, flipY: true })]}
        onSaveSpy={onSaveSpy}
        onSelectSpy={onSelectSpy}
        onFlushSpy={onFlushSpy}
      />
    );
    await settled();

    const more = () => screen.getByRole('button', { name: 'More' });

    // Duplicate creates a second item without `generated` or cleared `flipX` and selects it.
    await userEvent.click(more());
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Duplicate' }));
    await waitFor(() => expect(onSaveSpy).toHaveBeenCalledTimes(1));
    await waitForMoreMenuClosed(more);
    expect(onFlushSpy).toHaveBeenCalled();
    const saved = onSaveSpy.mock.calls[0]![0] as CarvingV1;
    expect(saved.items).toHaveLength(2);
    const copy = saved.items[1]!;
    expect(copy.x).toBe(162);
    expect(copy.y).toBe(82);
    expect(copy.flipY).toBe(true);
    expect('flipX' in copy).toBe(false);
    expect('generated' in copy).toBe(false);
    expect(onSelectSpy).toHaveBeenLastCalledWith(copy.id);
    expect(screen.getAllByTestId('carving-item')).toHaveLength(2);
  });

  it('supports Arrow nudge, Mod+D duplicate, and Delete/Backspace with stopPropagation(), ignoring input/cutout/replace guards', async () => {
    const onUpdateSpy = vi.fn();
    const onDeleteSpy = vi.fn();
    const onSaveSpy = vi.fn();
    const windowKeySpy = vi.fn();
    window.addEventListener('keydown', windowKeySpy);
    try {
      const item: CarvingItemV1 = {
        id: 'item-1',
        art: { kind: 'svg', svg: '<svg/>', fileName: 'box.svg' },
        height: 20,
        x: 100,
        y: 50,
        rotation: 0,
        outline: rect(-10, -10, 10, 10),
      };
      render(<CanvasHarness initialItems={[item]} onUpdateSpy={onUpdateSpy} onDeleteSpy={onDeleteSpy} onSaveSpy={onSaveSpy} />);
      await settled();

      const svg = screen.getByTestId('carving-item').closest('svg') as unknown as SVGSVGElement;

      // ArrowUp increases board Y by 1 mm; Shift+ArrowRight increases X by 0.1 mm.
      fireEvent.keyDown(svg, { key: 'ArrowUp' });
      expect(onUpdateSpy).toHaveBeenLastCalledWith('item-1', { x: 100, y: 51 });
      expect(windowKeySpy).not.toHaveBeenCalled();

      fireEvent.keyDown(svg, { key: 'ArrowRight', shiftKey: true });
      expect(onUpdateSpy).toHaveBeenLastCalledWith('item-1', { x: 100.1, y: 51 });

      // Typing inside SelectionBar's input must NOT trigger canvas delete/nudge/duplicate.
      const heightInput = screen.getByLabelText('Height (mm)');
      fireEvent.keyDown(heightInput, { key: 'Delete' });
      expect(onDeleteSpy).not.toHaveBeenCalled();
      windowKeySpy.mockClear();

      // Ctrl+D duplicates and stops propagation.
      fireEvent.keyDown(svg, { key: 'd', ctrlKey: true });
      await waitFor(() => expect(onSaveSpy).toHaveBeenCalledTimes(1));
      expect(screen.getAllByTestId('carving-item')).toHaveLength(2);
      expect(windowKeySpy).not.toHaveBeenCalled();

      // Delete deletes selected item and stops propagation so window listener does NOT double-delete.
      fireEvent.keyDown(svg, { key: 'Delete' });
      expect(onDeleteSpy).toHaveBeenCalledTimes(1);
      expect(windowKeySpy).not.toHaveBeenCalled();
      await settled();
      expect(screen.getAllByTestId('carving-item')).toHaveLength(1);
    } finally {
      window.removeEventListener('keydown', windowKeySpy);
    }

    // When selectedId === kCutoutSelection or assistant.replace.on is true, Delete is ignored and bubbles cleanly.
    cleanup();
    const cutoutDeleteSpy = vi.fn();
    const cutoutWindowSpy = vi.fn();
    window.addEventListener('keydown', cutoutWindowSpy);
    try {
      const item: CarvingItemV1 = {
        id: 'item-1',
        art: { kind: 'svg', svg: '<svg/>', fileName: 'box.svg' },
        height: 20,
        x: 100,
        y: 50,
        rotation: 0,
        outline: rect(-10, -10, 10, 10),
      };
      render(
        <CanvasHarness initialItems={[item]} initialSelectedId={kCutoutSelection} editingOverride={item} onDeleteSpy={cutoutDeleteSpy} />
      );
      await settled();
      const svg = screen.getByTestId('carving-item').closest('svg') as unknown as SVGSVGElement;
      fireEvent.keyDown(svg, { key: 'Delete' });
      expect(cutoutDeleteSpy).not.toHaveBeenCalled();
      expect(cutoutWindowSpy).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('keydown', cutoutWindowSpy);
    }
  });

  it('snaps to sibling item centers with board-relative SVG guides', async () => {
    const onUpdateSpy = vi.fn();
    const itemA: CarvingItemV1 = {
      id: 'item-a',
      art: { kind: 'svg', svg: '<svg/>', fileName: 'a.svg' },
      height: 20,
      x: 200,
      y: 100,
      rotation: 0,
      outline: rect(-10, -10, 10, 10),
    };
    const itemB: CarvingItemV1 = {
      id: 'item-b',
      art: { kind: 'svg', svg: '<svg/>', fileName: 'b.svg' },
      height: 20,
      x: 80,
      y: 30,
      rotation: 0,
      // Local [0..20] x [0..10] -> placed center at (90, 35) in Y-up board mm.
      outline: rect(0, 0, 20, 10),
    };
    render(<CanvasHarness initialItems={[itemA, itemB]} onUpdateSpy={onUpdateSpy} />);
    await settled();

    const firstPath = screen.getAllByTestId('carving-item')[0]!;
    const svg = firstPath.closest('svg') as unknown as SVGSVGElement;

    // Drag item-a near sibling item-b center (90, 35): SVG guideY should be kBoard.h - 35 = 105.
    fireEvent.pointerDown(firstPath, clientAt(svg, 200, 100));
    fireEvent.pointerMove(svg, clientAt(svg, 92, 33));
    const guideX = screen.getByTestId('carve-guide-x');
    const guideY = screen.getByTestId('carve-guide-y');
    expect(Number(guideX.getAttribute('x1'))).toBeCloseTo(90, 5);
    expect(Number(guideX.getAttribute('x2'))).toBeCloseTo(90, 5);
    expect(Number(guideY.getAttribute('y1'))).toBeCloseTo(kBoard.h - 35, 5);
    expect(Number(guideY.getAttribute('y2'))).toBeCloseTo(kBoard.h - 35, 5);

    fireEvent.pointerUp(svg, clientAt(svg, 92, 33));
    await settled();

    expect(screen.queryByTestId('carve-guide-x')).toBeNull();
    expect(screen.queryByTestId('carve-guide-y')).toBeNull();
    expect(onUpdateSpy).toHaveBeenCalledTimes(1);
    const [updatedId, updatedChange] = onUpdateSpy.mock.calls[0] as [string, { x: number; y: number }];
    expect(updatedId).toBe('item-a');
    expect(updatedChange.x).toBeCloseTo(90, 5);
    expect(updatedChange.y).toBeCloseTo(35, 5);
  });

  it('deselects item and cutout on Escape without disturbing inline edit, drags, or modifiers', async () => {
    const onSelectSpy = vi.fn();
    const windowKeySpy = vi.fn();
    window.addEventListener('keydown', windowKeySpy);
    try {
      const item: CarvingItemV1 = {
        id: 'item-1',
        art: { kind: 'svg', svg: '<svg/>', fileName: 'box.svg' },
        height: 20,
        x: 100,
        y: 50,
        rotation: 0,
        outline: rect(-10, -10, 10, 10),
      };
      render(<CanvasHarness initialItems={[item]} onSelectSpy={onSelectSpy} />);
      await settled();

      const svg = screen.getByTestId('carving-item').closest('svg') as unknown as SVGSVGElement;

      // Modifier + Escape is ignored and propagates.
      fireEvent.keyDown(svg, { key: 'Escape', ctrlKey: true });
      expect(onSelectSpy).not.toHaveBeenCalled();
      expect(windowKeySpy).toHaveBeenCalledTimes(1);
      windowKeySpy.mockClear();

      // Plain Escape deselects and stops propagation.
      fireEvent.keyDown(svg, { key: 'Escape' });
      expect(onSelectSpy).toHaveBeenCalledWith(null);
      expect(windowKeySpy).not.toHaveBeenCalled();
      await settled();
      expect(screen.queryByRole('toolbar')).toBeNull();

      // Pressing Escape when nothing is selected does not fire onSelect(null).
      onSelectSpy.mockClear();
      fireEvent.keyDown(svg, { key: 'Escape' });
      expect(onSelectSpy).not.toHaveBeenCalled();

      // Pressing Escape during drag does not deselect.
      fireEvent.pointerDown(screen.getByTestId('carving-item'), clientAt(svg, 100, 50));
      onSelectSpy.mockClear();
      fireEvent.keyDown(svg, { key: 'Escape' });
      expect(onSelectSpy).not.toHaveBeenCalled();
      fireEvent.pointerUp(svg, clientAt(svg, 100, 50));
      await settled();
    } finally {
      window.removeEventListener('keydown', windowKeySpy);
    }

    // Cutout selection also clears on Escape, and inlineId blocks Escape deselection.
    cleanup();
    const cutoutSelectSpy = vi.fn();
    const item: CarvingItemV1 = {
      id: 'item-1',
      art: { kind: 'svg', svg: '<svg/>', fileName: 'box.svg' },
      height: 20,
      x: 100,
      y: 50,
      rotation: 0,
      outline: rect(-10, -10, 10, 10),
    };
    render(<CanvasHarness initialItems={[item]} initialSelectedId={kCutoutSelection} onSelectSpy={cutoutSelectSpy} />);
    await settled();
    const svgCutout = screen.getByTestId('carving-item').closest('svg') as unknown as SVGSVGElement;
    fireEvent.keyDown(svgCutout, { key: 'Escape' });
    expect(cutoutSelectSpy).toHaveBeenCalledWith(null);

    cleanup();
    const inlineSelectSpy = vi.fn();
    const textItem: CarvingItemV1 = {
      id: 'item-text',
      art: { kind: 'text', text: 'Hi', font: 'serif' },
      height: 20,
      x: 100,
      y: 50,
      rotation: 0,
      outline: rect(-10, -10, 10, 10),
    };
    render(<CanvasHarness initialItems={[textItem]} initialInlineId="item-text" onSelectSpy={inlineSelectSpy} />);
    await settled();
    const svgInline = screen.getByRole('img');
    fireEvent.keyDown(svgInline, { key: 'Escape' });
    expect(inlineSelectSpy).not.toHaveBeenCalled();
  });
});
