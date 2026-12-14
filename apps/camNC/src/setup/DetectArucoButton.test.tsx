import { detectMarkersInStillFrame } from '@/store/store-p3p';
import { toast } from '@wbcnc/ui/components/sonner';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DetectArucosButton } from './DetectArucoButton';

vi.mock('@/store/store-p3p', () => ({
  detectMarkersInStillFrame: vi.fn(),
}));

vi.mock('@wbcnc/ui/components/sonner', () => ({
  toast: { error: vi.fn() },
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('DetectArucosButton', () => {
  it('disables detection when requested by parent video readiness gating', () => {
    render(<DetectArucosButton onMarkersDetected={vi.fn()} disabled />);
    const btn = screen.getByRole('button', { name: /Detect markers/i });
    expect(btn.hasAttribute('disabled')).toBe(true);
    fireEvent.click(btn);
    expect(detectMarkersInStillFrame).not.toHaveBeenCalled();
  });

  it('shows a toast error instead of throwing when ArUco detection rejects', async () => {
    vi.mocked(detectMarkersInStillFrame).mockRejectedValueOnce(new Error('Expected 4 markers, detected 2'));
    const onDetected = vi.fn();
    render(<DetectArucosButton onMarkersDetected={onDetected} />);

    fireEvent.click(screen.getByRole('button', { name: /Detect markers/i }));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Failed to detect ArUco markers', {
        description: 'Expected 4 markers, detected 2',
      })
    );
    expect(onDetected).not.toHaveBeenCalled();
  });
});
