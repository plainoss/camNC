import { cleanup, render, screen } from '@testing-library/react';
import { userEvent } from '@vitest/browser/context';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cuttingKey, useCuttingData } from '../cuttingData';
import { kDefaultBit } from '../planSettings';
import { InlineCuttingValue } from './CuttingDataEditor';

afterEach(() => {
  cleanup();
  useCuttingData.setState({ saved: {} });
});

describe('a cutting value on the open operation', () => {
  it('applies to this job on Enter', async () => {
    const onJobChange = vi.fn();
    render(<InlineCuttingValue bit={kDefaultBit} material="plywood" job={{ feed: 2000 }} onJobChange={onJobChange} field="stepdown" />);
    await userEvent.fill(screen.getByRole('textbox', { name: 'Stepdown' }), '3.5');
    await userEvent.keyboard('{Enter}');
    expect(onJobChange).toHaveBeenCalledWith({ feed: 2000, stepdown: 3.5 });
  });

  it('saves for the bit + material where the bit has no job values', async () => {
    render(<InlineCuttingValue bit={kDefaultBit} material="plywood" field="feed" />);
    await userEvent.fill(screen.getByRole('textbox', { name: 'Feed' }), '2400');
    await userEvent.keyboard('{Enter}');
    expect(useCuttingData.getState().saved[cuttingKey(kDefaultBit, 'plywood')]).toEqual({ feed: 2400 });
  });
});
