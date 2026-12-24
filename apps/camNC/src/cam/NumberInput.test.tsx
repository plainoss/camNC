import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NumberInput } from './NumberInput';

afterEach(cleanup);

describe('NumberInput external sync', () => {
  it('clears a stale invalid draft when value or empty changes while unfocused', () => {
    const onCommit = vi.fn();
    const { rerender } = render(<NumberInput id="n-sync" aria-label="Height" value={400} min={10} max={4000} onCommit={onCommit} />);
    const input = screen.getByRole('textbox', { name: 'Height' }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'abc' } });
    fireEvent.blur(input);
    expect(input.value).toBe('abc');
    expect(input.getAttribute('aria-invalid')).toBe('true');

    rerender(<NumberInput id="n-sync" aria-label="Height" value={750} min={10} max={4000} onCommit={onCommit} />);
    expect(input.value).toBe('750');
    expect(input.hasAttribute('aria-invalid')).toBe(false);

    fireEvent.change(input, { target: { value: 'bad' } });
    fireEvent.blur(input);
    expect(input.value).toBe('bad');
    rerender(<NumberInput id="n-sync" aria-label="Height" value={750} empty min={10} max={4000} onCommit={onCommit} />);
    expect(input.value).toBe('');
    expect(input.hasAttribute('aria-invalid')).toBe(false);
  });

  it('preserves multi-character typing like "12.50" on commit="change" when focused', () => {
    function Controlled() {
      const [v, setV] = useState(1);
      return <NumberInput id="n-change" aria-label="Depth" value={v} commit="change" min={0} max={100} onCommit={setV} />;
    }
    render(<Controlled />);
    const input = screen.getByRole('textbox', { name: 'Depth' }) as HTMLInputElement;
    input.focus();
    fireEvent.change(input, { target: { value: '12.5' } });
    fireEvent.change(input, { target: { value: '12.50' } });
    expect(input.value).toBe('12.50');
    fireEvent.blur(input);
    expect(input.value).toBe('12.5');
  });

  it('clears a stale draft when resetKey increments while unfocused', () => {
    const { rerender } = render(
      <NumberInput id="n-reset" aria-label="Width" value={574} min={10} max={4000} resetKey={0} onCommit={() => {}} />
    );
    const input = screen.getByRole('textbox', { name: 'Width' }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'abc' } });
    fireEvent.blur(input);
    expect(input.value).toBe('abc');
    rerender(<NumberInput id="n-reset" aria-label="Width" value={574} min={10} max={4000} resetKey={1} onCommit={() => {}} />);
    expect(input.value).toBe('574');
    expect(input.hasAttribute('aria-invalid')).toBe(false);
  });
});
