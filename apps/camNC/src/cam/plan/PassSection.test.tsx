import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OpSummary } from '../camTypes';
import { hasPassSection, sectionBands } from './passBands';
import { PassSection } from './PassSection';

afterEach(cleanup);

const outline = (levels: number[], finishes?: boolean): OpSummary => ({
  name: 'outline',
  label: 'Outline',
  kind: 'profile',
  tool: { number: 1, diameter: 3.175 },
  zTop: 3,
  zBottom: -0.3,
  depthSteps: levels.length,
  levels,
  ...(finishes && { finishes }),
  stepdown: 3.3,
  feeds: [1800],
  timeMin: 1,
});

describe('PassSection', () => {
  it('shows a 3 mm board cut in one lap with the finish lap off, and switches it on for the job', () => {
    const onChange = vi.fn();
    render(<PassSection op={outline([-0.3])} choices={{ finishLap: false, entry: 'plunge', onChange }} />);
    expect(screen.getByText('1 lap')).toBeTruthy();
    const finish = screen.getByRole('switch', { name: 'Finish lap' });
    expect(finish.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(finish);
    expect(onChange).toHaveBeenCalledWith({ finishLap: true });
    expect(screen.getByRole('button', { name: 'Plunge' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Ramp' }));
    expect(onChange).toHaveBeenCalledWith({ entry: 'ramp' });
  });

  it('draws the finish lap apart from roughing', () => {
    const { container } = render(
      <PassSection op={outline([1, -0.3], true)} choices={{ finishLap: true, entry: 'plunge', onChange: () => {} }} />
    );
    expect(screen.getByText('2 laps')).toBeTruthy();
    expect([...container.querySelectorAll('[data-band]')].map(b => b.getAttribute('data-band'))).toEqual(['rough', 'finish']);
  });

  it('offers no finish lap on pockets, and no section for bits that follow surfaces', () => {
    render(<PassSection op={{ ...outline([-0.3]), kind: 'pocket' }} choices={{ finishLap: false, entry: 'plunge', onChange: () => {} }} />);
    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.getByText('1 pass')).toBeTruthy();
    expect(hasPassSection({ ...outline([-0.3]), tool: { number: 2, diameter: 6, shape: 'ball' } })).toBe(false);
    expect(hasPassSection({ ...outline([-0.3]), kind: 'vcarve' })).toBe(false);
  });

  it('places each band at its depth, top down', () => {
    const [rough, finish] = sectionBands(outline([1, -0.3], true));
    expect(rough.y0).toBeLessThan(rough.y1);
    expect(finish.y0).toBeCloseTo(rough.y1);
    expect(finish.finish).toBe(true);
  });
});

describe('PassSection on a through hole', () => {
  it('names the hole wall', () => {
    render(
      <PassSection
        op={{ ...outline([-0.3]), label: 'Platform · Through hole' }}
        choices={{ finishLap: false, entry: 'plunge', onChange: () => {} }}
      />
    );
    expect(screen.getByText('Hole wall, side view')).toBeTruthy();
    cleanup();
  });
});
