import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DemoGate } from './DemoGate';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('DemoGate', () => {
  it('calls onReady inside useEffect rather than synchronously during render', () => {
    const events: string[] = [];
    const onReady = vi.fn(() => events.push('onReady'));
    function Child() {
      events.push('render');
      return <div>ready</div>;
    }
    render(
      <DemoGate onReady={onReady}>
        <Child />
      </DemoGate>
    );
    expect(screen.getByText('ready')).toBeTruthy();
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['render', 'onReady']);
  });
});
