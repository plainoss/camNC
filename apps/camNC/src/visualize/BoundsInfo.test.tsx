import { useCamMachine } from '@/cam/machine/camMachine';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { Box2, Box3, Vector2, Vector3 } from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoundsInfo } from './BoundsInfo';
import { getTimeAgoLocale } from './timeAgoLocale';

const pnpResult = vi.hoisted(() => ({ lastPnPTime: Date.now() - 120_000, lastReprojectionError: 0.2 }));
const camera = vi.hoisted(() => ({ ready: true }));

interface MockStoreState {
  toolpath?: { getBounds: () => Box3 };
  machineBounds?: Box2 | null;
  toolpathOffset?: Vector3;
  setToolpathOffset?: (offset: Vector3) => void;
}

const storeState = vi.hoisted<{ current: MockStoreState }>(() => ({
  current: { toolpath: undefined },
}));

vi.mock('@/store/store', () => ({
  useStore: (selector: (state: MockStoreState) => unknown) => selector(storeState.current),
  usePnPResult: () => pnpResult,
  useIsCameraReady: () => camera.ready,
}));
vi.mock('@tanstack/react-router', () => ({
  ClientOnly: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('./RecomputePnpButton', () => ({ RecomputePnpButton: () => null }));

afterEach(() => {
  cleanup();
  camera.ready = true;
  storeState.current = { toolpath: undefined };
  useCamMachine.setState({ preparingRun: false });
  vi.restoreAllMocks();
});

describe('relative-time locale', () => {
  it.each(['en-US@posix', 'en_US', ''])('falls back to English for invalid locale %s', language => {
    expect(getTimeAgoLocale(language)).toBe('en');
  });

  it('falls back to English when no browser locale is available', () => {
    expect(getTimeAgoLocale(undefined)).toBe('en');
  });

  it('preserves and canonicalizes valid non-English locales', () => {
    expect(getTimeAgoLocale('de-at')).toBe('de-AT');
  });
});

describe('BoundsInfo relative time', () => {
  it.each([
    { language: 'en-US@posix', expectedLocale: 'en' },
    { language: 'de-AT', expectedLocale: 'de-AT' },
  ])('renders real TimeAgo with browser locale $language', ({ language, expectedLocale }) => {
    vi.spyOn(navigator, 'language', 'get').mockReturnValue(language);
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue([language]);
    pnpResult.lastPnPTime = Date.now() - 120_000;

    const { container } = render(<BoundsInfo />);

    expect(container.querySelector('time')?.textContent).toBe(
      new Intl.RelativeTimeFormat(expectedLocale, { numeric: 'auto', style: 'long' }).format(-2, 'minute')
    );
  });
});

describe('BoundsInfo without a camera', () => {
  it('leaves out the camera pose, e.g. one saved before the camera was removed', () => {
    camera.ready = false;
    const { container } = render(<BoundsInfo />);
    expect(container.textContent).not.toContain('PnP');
    expect(container.textContent).toContain('No program loaded');
  });
});

describe('BoundsInfo travel bounds and quick placement', () => {
  it('shows placed bed bounds when toolpath fits inside machine bounds', () => {
    storeState.current = {
      toolpath: { getBounds: () => new Box3(new Vector3(10, 20, -2), new Vector3(110, 70, 5)) },
      machineBounds: new Box2(new Vector2(0, 0), new Vector2(300, 200)),
      toolpathOffset: new Vector3(5, 10, 0),
      setToolpathOffset: vi.fn(),
    };

    const { container } = render(<BoundsInfo />);
    expect(container.textContent).toContain('Bed X: [15.00, 115.00]');
    expect(container.textContent).toContain('Bed Y: [30.00, 80.00]');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: /Move inside bed|Center on bed/ })).toBeNull();
  });

  it('shows overflow warning and moves toolpath inside bed on click while preserving Z', () => {
    const setToolpathOffset = vi.fn();
    storeState.current = {
      toolpath: { getBounds: () => new Box3(new Vector3(10, 20, -3), new Vector3(110, 70, 5)) },
      machineBounds: new Box2(new Vector2(0, 0), new Vector2(300, 200)),
      toolpathOffset: new Vector3(-25, 40, 2.5),
      setToolpathOffset,
    };

    render(<BoundsInfo />);
    expect(screen.getByRole('alert').textContent).toContain('Out of machine travel by 15.0 mm');

    fireEvent.click(screen.getByRole('button', { name: 'Move inside bed' }));
    expect(setToolpathOffset).toHaveBeenCalledTimes(1);
    const updated = setToolpathOffset.mock.calls[0][0] as Vector3;
    expect(updated.x).toBe(-10);
    expect(updated.y).toBe(40);
    expect(updated.z).toBe(2.5);
  });

  it('offers Center on bed for oversized toolpaths and preserves Z', () => {
    const setToolpathOffset = vi.fn();
    storeState.current = {
      toolpath: { getBounds: () => new Box3(new Vector3(0, 0, -2), new Vector3(400, 100, 5)) },
      machineBounds: new Box2(new Vector2(0, 0), new Vector2(300, 200)),
      toolpathOffset: new Vector3(10, 10, 4.5),
      setToolpathOffset,
    };

    render(<BoundsInfo />);
    expect(screen.getByRole('alert').textContent).toContain('Out of machine travel by 110.0 mm');

    fireEvent.click(screen.getByRole('button', { name: 'Center on bed' }));
    expect(setToolpathOffset).toHaveBeenCalledTimes(1);
    const updated = setToolpathOffset.mock.calls[0][0] as Vector3;
    expect(updated.x).toBe(-50);
    expect(updated.y).toBe(50);
    expect(updated.z).toBe(4.5);
  });

  it('handles empty Box3 bounds safely without warning or placement mutation', () => {
    const setToolpathOffset = vi.fn();
    storeState.current = {
      toolpath: { getBounds: () => new Box3() },
      machineBounds: new Box2(new Vector2(0, 0), new Vector2(300, 200)),
      toolpathOffset: new Vector3(0, 0, 0),
      setToolpathOffset,
    };

    const { container } = render(<BoundsInfo />);
    expect(container.textContent).not.toContain('Infinity');
    expect(container.textContent).not.toContain('Bed X');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(setToolpathOffset).not.toHaveBeenCalled();
  });

  it('disables placement action and guards click when setup is locked', () => {
    const setToolpathOffset = vi.fn();
    useCamMachine.setState({ preparingRun: true });
    storeState.current = {
      toolpath: { getBounds: () => new Box3(new Vector3(10, 20, -2), new Vector3(110, 70, 5)) },
      machineBounds: new Box2(new Vector2(0, 0), new Vector2(300, 200)),
      toolpathOffset: new Vector3(-25, 40, 0),
      setToolpathOffset,
    };

    render(<BoundsInfo />);
    const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Move inside bed' });
    expect(button.disabled).toBe(true);
    expect(button.title).toContain('Preparing a program');

    fireEvent.click(button);
    expect(setToolpathOffset).not.toHaveBeenCalled();
  });
});
