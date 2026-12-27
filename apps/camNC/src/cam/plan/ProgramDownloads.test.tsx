import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@wbcnc/ui/components/dropdown-menu';
import type { PlanResult } from '../camTypes';
import { ProgramDownloads } from './ProgramDownloads';

afterEach(cleanup);
const programs: PlanResult['programs'] = [
  { tool: 1, diameter: 3.175, gcode: '(first)', timeMin: 1, setupSheet: '# First setup' },
  { tool: 1, diameter: 3.175, gcode: '(second speed)', timeMin: 2 },
];
const show = (items: PlanResult['programs'] = programs, disabled = false) => {
  const download = vi.fn();
  render(
    <DropdownMenu open>
      <DropdownMenuTrigger asChild>
        <button>Downloads</button>
      </DropdownMenuTrigger>
      <DropdownMenuContent>
        <ProgramDownloads programs={items} disabled={disabled} onDownload={download} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
  return download;
};

describe('program downloads', () => {
  it('keeps single-program labels exact without tool or duration suffixes', () => {
    const single = [{ tool: 1, diameter: 3.175, gcode: '(only)', timeMin: 2.5, setupSheet: '# Setup' }];
    const download = show(single);
    const gcodeItem = screen.getByRole('menuitem', { name: 'Download G-code' });
    const setupItem = screen.getByRole('menuitem', { name: 'Download setup sheet' });
    expect(gcodeItem.textContent?.trim()).toBe('Download G-code');
    expect(setupItem.textContent?.trim()).toBe('Download setup sheet');
    fireEvent.click(gcodeItem);
    expect(download).toHaveBeenCalledWith(single[0], 'gcode');
  });

  it('keeps separate same-tool programs with formatted durations and downloads the matching setup', () => {
    const download = show();
    expect(screen.getAllByRole('menuitem', { name: /Download G-code/ })).toHaveLength(2);
    expect(screen.getByRole('menuitem', { name: 'Download G-code · P1 T1 ⌀3.175 · 1:00' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Download setup sheet · P1 T1 ⌀3.175 · 1:00' })).toBeTruthy();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Download G-code · P2 T1 ⌀3.175 · 2:00' }));
    expect(download).toHaveBeenCalledWith(programs[1], 'gcode');
    fireEvent.click(screen.getByRole('menuitem', { name: /Download setup sheet/ }));
    expect(download).toHaveBeenCalledWith(programs[0], 'setup');
  });

  it('omits P-index for distinct tools and omits duration when timeMin is non-positive or non-finite', () => {
    const mixed: PlanResult['programs'] = [
      { tool: 1, diameter: 3.175, gcode: '(p1)', timeMin: 1.5, setupSheet: '# Setup 1' },
      { tool: 2, diameter: 6, gcode: '(p2)', timeMin: 0 },
      { tool: 3, diameter: 8, gcode: '(p3)', timeMin: Number.NaN },
    ];
    show(mixed);
    expect(screen.getByRole('menuitem', { name: 'Download G-code · T1 ⌀3.175 · 1:30' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Download setup sheet · T1 ⌀3.175 · 1:30' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Download G-code · T2 ⌀6' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Download G-code · T3 ⌀8' })).toBeTruthy();
  });

  it('retains the program safety gate for all exports', () => {
    const download = show(programs, true);
    for (const item of screen.getAllByRole('menuitem')) expect(item.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(screen.getByRole('menuitem', { name: /Download setup sheet/ }));
    expect(download).not.toHaveBeenCalled();
  });
});
