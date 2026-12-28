import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseGCode, type ParsedToolpath } from './gcodeParsing';
import { getPlasmaColor } from './toolpathColors';
import { ZDepthLegend } from './ZDepthLegend';

const storeState = vi.hoisted<{ toolpath: ParsedToolpath | null }>(() => ({
  toolpath: null,
}));

vi.mock('../store/store', () => ({
  useStore: (selector: (state: typeof storeState) => unknown) => selector(storeState),
}));

afterEach(() => {
  cleanup();
  storeState.toolpath = null;
});

describe('ZDepthLegend', () => {
  it('renders nothing when toolpath is null or has non-finite cut bounds', () => {
    const { container, rerender } = render(<ZDepthLegend />);
    expect(container.firstChild).toBeNull();

    storeState.toolpath = parseGCode('');
    rerender(<ZDepthLegend />);
    expect(container.firstChild).toBeNull();

    storeState.toolpath = parseGCode('(comment only toolpath)');
    rerender(<ZDepthLegend />);
    expect(container.firstChild).toBeNull();
  });

  it('renders a solid swatch and single-depth readout without NaN% styles for single-depth toolpaths', () => {
    storeState.toolpath = parseGCode('G21 G90\nG0 X0 Y0 Z-1\nG1 X40 Y0 F500\nG1 X40 Y20');
    const { container } = render(<ZDepthLegend />);

    expect(screen.getByText('Z Depth Visualization')).toBeTruthy();
    expect(screen.getByText('-1 mm · Single cut depth')).toBeTruthy();
    expect(screen.queryByText('Max Depth')).toBeNull();
    expect(screen.queryByText('Min Depth')).toBeNull();

    const styledNodes = Array.from(container.querySelectorAll<HTMLElement>('[style]'));
    expect(styledNodes.length).toBeGreaterThan(0);
    for (const node of styledNodes) {
      expect(node.getAttribute('style') ?? '').not.toContain('NaN');
      expect(node.style.left).toBe('');
    }

    const swatch = styledNodes[0]!;
    expect(swatch.style.backgroundColor).toBeTruthy();
    expect(getPlasmaColor(0).getHexString()).toMatch(/^[0-9a-f]{6}$/i);
  });

  it('renders gradient, Min/Max Depth labels, and 3 intermediate percentage ticks for multi-depth toolpaths', () => {
    storeState.toolpath = parseGCode('G21 G90\nG0 X0 Y0 Z5\nG1 Z-1 F100\nG1 X40\nG1 Y20\nG1 Z-2.5\nG1 X0\nG1 Y0');
    const { container } = render(<ZDepthLegend />);

    expect(screen.getByText('-2.5 mm')).toBeTruthy();
    expect(screen.getByText('Max Depth')).toBeTruthy();
    expect(screen.getByText('-1 mm')).toBeTruthy();
    expect(screen.getByText('Min Depth')).toBeTruthy();

    const ticks = Array.from(container.querySelectorAll<HTMLElement>('[style*="left:"]'));
    expect(ticks).toHaveLength(3);
    expect(ticks.map(t => t.style.left)).toEqual(['25%', '50%', '75%']);
  });
});
