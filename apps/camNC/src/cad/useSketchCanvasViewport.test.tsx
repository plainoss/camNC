import { act, cleanup, render } from '@testing-library/react';
import { useRef, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { View } from './cadEditorShared';
import type { SketchEditorInput } from './sketchEditorInput';
import { sketchPointerDown } from './sketchPointerDown';
import { sketchPointerMove } from './sketchPointerMove';
import { isSketchMultiTouchActive, useSketchTouchGestures, useSketchWheelZoom } from './useSketchCanvasViewport';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function Harness({ initial = { x: -50, y: -50, w: 100, h: 100 }, turned = false }: { initial?: View; turned?: boolean }) {
  const svg = useRef<SVGSVGElement | null>(null);
  const group = useRef<SVGGElement | null>(null);
  const [view, setView] = useState<View>(initial);
  useSketchWheelZoom(svg, group, setView);
  useSketchTouchGestures(svg, setView, group);
  return (
    <svg
      ref={svg}
      data-testid="sketch-svg"
      data-sketch-turned={turned ? '' : undefined}
      width={400}
      height={400}
      style={{ width: 400, height: 400, display: 'block' }}
      viewBox={`${view.x} ${view.y} ${view.w} ${view.h}`}>
      <g ref={group} transform={turned ? 'matrix(0 1 -1 0 0 0)' : undefined} />
    </svg>
  );
}

function touch(target: EventTarget, type: string, pointerId: number, x: number, y: number) {
  target.dispatchEvent(
    new PointerEvent(type, {
      pointerId,
      pointerType: 'touch',
      button: 0,
      buttons: type === 'pointerup' || type === 'pointercancel' ? 0 : 1,
      clientX: x,
      clientY: y,
      bubbles: true,
      cancelable: true,
    })
  );
}

function parseViewBox(svg: SVGSVGElement): View {
  const [x, y, w, h] = svg.getAttribute('viewBox')!.split(' ').map(Number);
  return { x: x!, y: y!, w: w!, h: h! };
}

describe('useSketchCanvasViewport touch gestures', () => {
  it('pans the sketch viewBox on two-finger drag without changing zoom', () => {
    const { getByTestId } = render(<Harness />);
    const svg = getByTestId('sketch-svg') as unknown as SVGSVGElement;
    const rect = svg.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;

    act(() => {
      touch(svg, 'pointerdown', 1, cx - 40, cy);
      expect(isSketchMultiTouchActive(svg)).toBe(false);
      touch(svg, 'pointerdown', 2, cx + 40, cy);
      expect(isSketchMultiTouchActive(svg)).toBe(true);
      // Pan both fingers right by 40px and down by 20px (with 400px -> 100mm viewBox, 1px = 0.25mm).
      touch(svg, 'pointermove', 1, cx, cy + 20);
      touch(svg, 'pointermove', 2, cx + 80, cy + 20);
      touch(svg, 'pointerup', 1, cx, cy + 20);
      // Remains active while the second finger is still down.
      expect(isSketchMultiTouchActive(svg)).toBe(true);
      touch(svg, 'pointerup', 2, cx + 80, cy + 20);
      expect(isSketchMultiTouchActive(svg)).toBe(false);
    });

    const next = parseViewBox(svg);
    expect(next.w).toBeCloseTo(100, 3);
    expect(next.h).toBeCloseTo(100, 3);
    expect(next.x).toBeCloseTo(-60, 2);
    expect(next.y).toBeCloseTo(-55, 2);
  });

  it('pinch-zooms around the midpoint between two fingers', () => {
    const { getByTestId } = render(<Harness />);
    const svg = getByTestId('sketch-svg') as unknown as SVGSVGElement;
    const rect = svg.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;

    act(() => {
      touch(svg, 'pointerdown', 1, cx - 25, cy);
      touch(svg, 'pointerdown', 2, cx + 25, cy);
      // Spread to 2x distance -> viewBox width/height halves to 50x50 centered at (0, 0).
      touch(svg, 'pointermove', 1, cx - 50, cy);
      touch(svg, 'pointermove', 2, cx + 50, cy);
      touch(svg, 'pointerup', 1, cx - 50, cy);
      touch(svg, 'pointerup', 2, cx + 50, cy);
    });

    const next = parseViewBox(svg);
    expect(next.w).toBeCloseTo(50, 2);
    expect(next.h).toBeCloseTo(50, 2);
    expect(next.x).toBeCloseTo(-25, 2);
    expect(next.y).toBeCloseTo(-25, 2);
  });

  it('un-rotates two-finger pan deltas when data-sketch-turned is active', () => {
    const { getByTestId } = render(<Harness turned />);
    const svg = getByTestId('sketch-svg') as unknown as SVGSVGElement;
    const rect = svg.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;

    act(() => {
      touch(svg, 'pointerdown', 1, cx - 20, cy);
      touch(svg, 'pointerdown', 2, cx + 20, cy);
      // matrix(0, 1, -1, 0): +40px screen X maps to -10mm viewBox Y (y goes from -50 to -40? No: -(-10) => -40).
      touch(svg, 'pointermove', 1, cx + 20, cy);
      touch(svg, 'pointermove', 2, cx + 60, cy);
      touch(svg, 'pointerup', 1, cx + 20, cy);
      touch(svg, 'pointerup', 2, cx + 60, cy);
    });

    const next = parseViewBox(svg);
    expect(next.x).toBeCloseTo(-50, 2);
    expect(next.y).toBeCloseTo(-40, 2);
  });

  it('cancels an active single-finger box/drag gesture when a second touch pointer arrives', () => {
    const setSelectionBox = vi.fn();
    const setSelected = vi.fn();
    const setDimension = vi.fn();
    const setCreationValues = vi.fn();
    const setRegionField = vi.fn();
    const setSelectedConstraints = vi.fn();
    const setMessage = vi.fn();
    const requestSketchCheck = vi.fn();
    const boxGesture = { current: null as any };
    const drag = { current: null as any };
    const annotationDrag = { current: null };
    const handleDrag = { current: null };
    const contextPress = { current: { phase: 'idle' } as any };
    const drawingGesture = { current: { phase: 'idle' } as any };
    const pan = { current: null };
    const pendingSnaps = { current: [] };

    function PointerHarness() {
      const svg = useRef<SVGSVGElement | null>(null);
      const group = useRef<SVGGElement | null>(null);
      const [view, setView] = useState<View>({ x: -50, y: -50, w: 100, h: 100 });
      useSketchTouchGestures(svg, setView, group);
      const editor = {
        busy: false,
        svg,
        drawingGroup: group,
        view,
        tool: 'select',
        sketch: { id: 's1', name: 'Sketch', entities: [], constraints: [] },
        sketchBackdrop: undefined,
        sketchTurn: [0, 0, 0, 1],
        usingEdges: false,
        pickedEdges: [],
        setPickedEdges: vi.fn(),
        setCreationValues,
        setRegionField,
        conicEditing: null,
        setConicEditing: vi.fn(),
        newCurveCommand: { current: null },
        pointAt: () => ({ x: 0, y: 0 }),
        setSelectedConstraints,
        dimensionSelection: [],
        projectPoint: (p: { x: number; y: number }) => p,
        modification: { phase: 'idle' },
        fixMode: false,
        constraintMode: null,
        pending: [],
        pendingSnaps,
        selected: [],
        setSelected,
        setDimension,
        boxGesture,
        drag,
        annotationDrag,
        handleDrag,
        contextPress,
        drawingGesture,
        pan,
        setSelectionBox,
        setSnapCue: vi.fn(),
        setDrawingCue: vi.fn(),
        setHoveredPoint: vi.fn(),
        setMessage,
        requestSketchCheck,
        setPending: vi.fn(),
        setLineContinuation: vi.fn(),
        restoreCanvasKeyboard: vi.fn(),
      } as unknown as SketchEditorInput;

      return (
        <svg
          ref={svg}
          data-testid="pointer-svg"
          width={400}
          height={400}
          style={{ width: 400, height: 400, display: 'block' }}
          viewBox={`${view.x} ${view.y} ${view.w} ${view.h}`}
          onPointerDown={e => sketchPointerDown(editor, e)}
          onPointerMove={e => sketchPointerMove(editor, e)}>
          <g ref={group} />
        </svg>
      );
    }

    const { getByTestId } = render(<PointerHarness />);
    const svg = getByTestId('pointer-svg') as unknown as SVGSVGElement;
    const rect = svg.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;

    act(() => {
      // Finger 1 starts a box-select gesture.
      touch(svg, 'pointerdown', 1, cx - 20, cy);
      expect(boxGesture.current).not.toBeNull();
      // Finger 2 arrives -> multi-touch cancels the box gesture and prevents pointermove from updating it.
      touch(svg, 'pointerdown', 2, cx + 20, cy);
      expect(boxGesture.current).toBeNull();
      touch(svg, 'pointermove', 1, cx - 40, cy + 20);
      touch(svg, 'pointermove', 2, cx + 40, cy + 20);
      touch(svg, 'pointerup', 1, cx - 40, cy + 20);
      touch(svg, 'pointerup', 2, cx + 40, cy + 20);
    });

    expect(setSelectionBox).toHaveBeenLastCalledWith(null);
    expect(parseViewBox(svg).w).toBeLessThan(100);
  });

  it('preserves mouse wheel zoom and ignores single-finger touch gestures for pan/zoom', () => {
    const { getByTestId } = render(<Harness />);
    const svg = getByTestId('sketch-svg') as unknown as SVGSVGElement;
    const rect = svg.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;

    act(() => {
      touch(svg, 'pointerdown', 1, cx, cy);
      touch(svg, 'pointermove', 1, cx + 40, cy + 40);
      touch(svg, 'pointerup', 1, cx + 40, cy + 40);
    });
    expect(parseViewBox(svg)).toEqual({ x: -50, y: -50, w: 100, h: 100 });

    act(() => {
      svg.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, clientX: cx, clientY: cy, bubbles: true, cancelable: true }));
    });
    expect(parseViewBox(svg).w).toBeLessThan(100);
  });
});
