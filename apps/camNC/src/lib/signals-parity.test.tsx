import { signal } from '@preact/signals-react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';

afterEach(cleanup);

it('updates a component reading a signal without calling useSignals()', async () => {
  const count = signal(0);
  function Counter() {
    return <output data-testid="signal-count">{count.value}</output>;
  }
  render(<Counter />);
  expect(screen.getByTestId('signal-count').textContent).toBe('0');
  count.value = 42;
  await expect.poll(() => screen.getByTestId('signal-count').textContent).toBe('42');
});
