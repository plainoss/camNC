import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { CreateVariablePopup } from './CreateVariablePopup';
import './cad.css';

afterEach(() => {
  cleanup();
  document.documentElement.classList.remove('dark');
  document.body.style.color = '';
});

it('keeps its title, tabs, labels and typed text readable on a dark page, as it opens outside the studio', () => {
  // A dark app theme: the page body has light text, which the popup must not take.
  document.documentElement.classList.add('dark');
  document.body.style.color = 'rgb(250, 250, 250)';
  render(
    <CreateVariablePopup
      at={{ left: 20, top: 20 }}
      name="material"
      value="1.8"
      kind="length"
      problem={null}
      onCreate={vi.fn()}
      onCancel={vi.fn()}
    />
  );
  const dialog = screen.getByRole('dialog', { name: 'Create variable' });
  expect(getComputedStyle(dialog).backgroundColor).toBe('rgb(255, 255, 255)');
  expect(getComputedStyle(dialog).colorScheme).toBe('light');
  for (const element of [
    screen.getByText('Create variable'),
    screen.getByRole('tab', { name: 'Angle' }),
    screen.getByRole('textbox', { name: 'Name' }),
    screen.getByRole('textbox', { name: 'Value' }),
  ])
    expect(getComputedStyle(element).color).toBe('rgb(36, 50, 71)');
  expect(getComputedStyle(screen.getByText('Description')).color).toBe('rgb(86, 103, 125)');
  expect(getComputedStyle(screen.getByRole('textbox', { name: 'Name' })).backgroundColor).toBe('rgb(255, 255, 255)');
});
