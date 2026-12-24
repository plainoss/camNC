import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useStore } from '@/store/store';
import '@/style.css';
import { DemoBanner } from './DemoBanner';

const demo = vi.hoisted(() => ({
  on: true,
  localPreview: false,
  rehearsalId: null as string | null,
  exitDemo: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => demo.navigate,
  Link: ({ children, to, className }: { children: ReactNode; to: string; className?: string }) => (
    <a href={to} className={className}>
      {children}
    </a>
  ),
}));
vi.mock('./demo-mode', () => ({
  exitDemo: demo.exitDemo,
  getRehearsalId: () => demo.rehearsalId,
  isDemoMode: () => demo.on,
  isLocalPreviewDemo: () => demo.localPreview,
  isDemoWithoutCamera: () => true,
}));
vi.mock('./demo-machine', () => ({ getDemoMachine: () => ({ speed: 4 }) }));

beforeEach(() => {
  useStore.setState({ toolpath: {} as never });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  demo.on = true;
  demo.localPreview = false;
  demo.rehearsalId = null;
  useStore.setState({ toolpath: null });
});

describe('DemoBanner', () => {
  it('keeps Exit and Set up my machine in Clerk-configured demo, with >=24px speed chips', () => {
    render(<DemoBanner />);
    expect(screen.getByText('Demo machine')).toBeTruthy();
    for (const label of ['1×', '4×', '16×']) {
      const chip = screen.getByRole('button', { name: label });
      expect(chip.getBoundingClientRect().height).toBeGreaterThanOrEqual(24);
    }
    fireEvent.click(screen.getByRole('button', { name: 'Set up my machine' }));
    expect(demo.exitDemo).toHaveBeenCalledWith('/start');
    fireEvent.click(screen.getByRole('button', { name: 'Exit' }));
    expect(demo.exitDemo).toHaveBeenCalledWith('/');
  });

  it('shows Local preview and Demo options instead of Exit loops in local preview mode', () => {
    demo.localPreview = true;
    render(<DemoBanner />);
    expect(screen.getByText(/Local preview/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Exit' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Set up my machine' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Demo options' }).getAttribute('href')).toBe('/demo');
  });
});
