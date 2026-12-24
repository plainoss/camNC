import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DemoHeaderMark } from './DemoHeaderMark';

const action = vi.hoisted(() => ({
  demo: true,
  localPreview: false,
  rehearsalId: null as string | null,
  exitDemo: vi.fn(),
  leaveRehearsal: vi.fn(),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={to}>{children}</a>,
}));
vi.mock('./demo-mode', () => ({
  exitDemo: action.exitDemo,
  getRehearsalId: () => action.rehearsalId,
  isDemoMode: () => action.demo,
  isLocalPreviewDemo: () => action.localPreview,
}));
vi.mock('../rehearsal/rehearsal', () => ({ leaveRehearsal: action.leaveRehearsal }));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  action.demo = true;
  action.localPreview = false;
  action.rehearsalId = null;
});

describe('DemoHeaderMark', () => {
  it('stays out of the page outside demo mode', () => {
    action.demo = false;
    expect(render(<DemoHeaderMark />).container.textContent).toBe('');
  });

  it('identifies local demo projects without claiming machine settings are saved, and leaves it', () => {
    render(<DemoHeaderMark />);
    expect(screen.getByText('Demo · local projects')).toBeTruthy();
    expect(screen.queryByText(/not saved/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Exit' }));
    expect(action.exitDemo).toHaveBeenCalledWith('/');
  });

  it('returns a rehearsal to its CAM job', () => {
    action.rehearsalId = 'r1';
    render(<DemoHeaderMark />);
    expect(screen.getByText(/Rehearsal · not saved/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Return to CAM' }));
    expect(action.leaveRehearsal).toHaveBeenCalledOnce();
    expect(action.exitDemo).not.toHaveBeenCalled();
  });

  it('replaces Exit with Demo options in local preview mode', () => {
    action.localPreview = true;
    render(<DemoHeaderMark />);
    expect(screen.getByText(/Local preview/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Exit' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Demo options' }).getAttribute('href')).toBe('/demo');
  });
});
