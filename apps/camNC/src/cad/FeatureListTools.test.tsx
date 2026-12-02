import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { setFeatureFilter } from './featureFilter';
import { FeatureFilterBox } from './FeatureListTools';
import './cad.css';
import './featureList.css';

afterEach(() => {
  cleanup();
  act(() => setFeatureFilter(''));
});

it('shows the filter syntax while the box is focused and empty, and gives way to the results once typing starts', () => {
  render(<FeatureFilterBox />);
  const box = screen.getByRole('searchbox', { name: 'Filter by name or type' });
  fireEvent.focus(box);
  expect(screen.getByRole('note')).toBeInTheDocument();
  fireEvent.change(box, { target: { value: 'ext' } });
  expect(screen.queryByRole('note')).toBeNull();
  expect(box).not.toHaveAttribute('aria-describedby');
});

it('closes the filter syntax on Escape until the box is focused again', () => {
  render(<FeatureFilterBox />);
  const box = screen.getByRole('searchbox', { name: 'Filter by name or type' });
  fireEvent.focus(box);
  fireEvent.keyDown(box, { key: 'Escape' });
  expect(screen.queryByRole('note')).toBeNull();
  fireEvent.blur(box);
  fireEvent.focus(box);
  expect(screen.getByRole('note')).toBeInTheDocument();
});
