import { useStore } from '@/store/store';
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SetupHubNav } from './SetupHubNav';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children: ReactNode; to: string }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}));

afterEach(() => {
  cleanup();
  useStore.setState(useStore.getInitialState(), true);
});

describe('SetupHubNav', () => {
  it('renders all 4 top-level setup tabs with current page marker', () => {
    render(<SetupHubNav active="bounds" />);
    expect(screen.getByRole('link', { name: 'Connection & Spindle' }).getAttribute('href')).toBe('/setup/fluidnc');
    const bounds = screen.getByRole('link', { name: 'Work Area' });
    expect(bounds.getAttribute('href')).toBe('/setup/machine-bounds');
    expect(bounds.getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('link', { name: 'Bits & Feeds' }).getAttribute('href')).toBe('/settings/bits');
    expect(screen.getByRole('link', { name: 'Camera (Optional)' }).getAttribute('href')).toBe('/setup/cameras');
    expect(screen.queryByRole('link', { name: 'Cutting data & feeds' })).toBeNull();
  });

  it('shows Bits library and Cutting data sub-links under Bits & Feeds', () => {
    render(<SetupHubNav active="tools" toolsSub="cutting-data" />);
    expect(screen.getByRole('link', { name: 'Bits library' }).getAttribute('href')).toBe('/settings/bits');
    const cutting = screen.getByRole('link', { name: 'Cutting data & feeds' });
    expect(cutting.getAttribute('href')).toBe('/settings/cutting-data');
    expect(cutting.getAttribute('aria-current')).toBe('page');
  });
});
