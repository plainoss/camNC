import { signal } from '@preact/signals-react';
import { toast } from '@wbcnc/ui/components/sonner';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigView } from './ConfigView';

const h = vi.hoisted(() => ({
  api: null as unknown as {
    isConnected: ReturnType<typeof signal<boolean>>;
    state: ReturnType<typeof signal<string | null>>;
    variant: ReturnType<typeof signal<'v4' | 'v3-81' | null>>;
    readConfigText: ReturnType<typeof vi.fn>;
  },
}));

vi.mock('@/lib/fluidnc/machine', () => ({ getCncApi: () => h.api }));

function makeApi(variant: 'v4' | 'v3-81' | null = 'v4') {
  return {
    isConnected: signal(true),
    state: signal<string | null>('Idle'),
    variant: signal<'v4' | 'v3-81' | null>(variant),
    readConfigText: vi.fn().mockResolvedValue('name: MPCNC\n'),
  };
}

beforeEach(() => {
  h.api = makeApi();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ConfigView', () => {
  it('disables Read config ($CD) when disconnected or non-idle', () => {
    h.api.isConnected.value = false;
    const { rerender } = render(<ConfigView />);
    const btn = screen.getByRole<HTMLButtonElement>('button', { name: 'Read config ($CD)' });
    expect(btn.disabled).toBe(true);

    h.api.isConnected.value = true;
    h.api.state.value = 'Run';
    rerender(<ConfigView />);
    expect(btn.disabled).toBe(true);

    h.api.state.value = 'Idle';
    rerender(<ConfigView />);
    expect(btn.disabled).toBe(false);
  });

  it('locks single-flight loading state with "Reading config…" while readConfigText() is pending and updates to Reload after success', async () => {
    let resolveRead!: (text: string) => void;
    h.api.readConfigText.mockImplementation(
      () =>
        new Promise<string>(resolve => {
          resolveRead = resolve;
        })
    );

    render(<ConfigView />);
    const btn = screen.getByRole<HTMLButtonElement>('button', { name: 'Read config ($CD)' });
    fireEvent.click(btn);

    expect(h.api.readConfigText).toHaveBeenCalledTimes(1);
    const loadingBtn = await screen.findByRole<HTMLButtonElement>('button', { name: 'Reading config…' });
    expect(loadingBtn.disabled).toBe(true);

    // Extra clicks while pending do not issue overlapping $CD reads.
    fireEvent.click(loadingBtn);
    expect(h.api.readConfigText).toHaveBeenCalledTimes(1);

    resolveRead('board: 6-Pack\nstepping:\n  engine: I2S_STREAM');
    const reloadBtn = await screen.findByRole<HTMLButtonElement>('button', { name: 'Reload config ($CD)' });
    expect(reloadBtn.disabled).toBe(false);
    expect(screen.getByText(/board: 6-Pack/)).toBeTruthy();
  });

  it('recovers loading state and displays an error toast when readConfigText() fails', async () => {
    const errorSpy = vi.spyOn(toast, 'error').mockImplementation(() => '');
    h.api.readConfigText.mockRejectedValueOnce(new Error('timeout waiting for $CD'));

    render(<ConfigView />);
    fireEvent.click(screen.getByRole('button', { name: 'Read config ($CD)' }));

    await waitFor(() =>
      expect(errorSpy).toHaveBeenCalledWith('Could not read the configuration', {
        description: 'timeout waiting for $CD',
      })
    );
    const btn = screen.getByRole<HTMLButtonElement>('button', { name: 'Read config ($CD)' });
    expect(btn.disabled).toBe(false);
  });

  it('shows the FluidNC 3.9.x warning banner only when variant is v3-81', () => {
    h.api = makeApi('v4');
    const { rerender } = render(<ConfigView />);
    expect(screen.queryByText(/FluidNC 3\.9\.x sends the whole configuration in one go/)).toBeNull();

    h.api.variant.value = 'v3-81';
    rerender(<ConfigView />);
    expect(screen.getByText(/FluidNC 3\.9\.x sends the whole configuration in one go/)).toBeTruthy();
  });
});
