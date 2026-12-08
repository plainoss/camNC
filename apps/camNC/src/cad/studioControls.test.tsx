import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import './cad.css';
import './featureDialog.css';

afterEach(() => {
  cleanup();
  document.documentElement.classList.remove('dark');
  document.documentElement.style.colorScheme = '';
});

it('keeps native checkboxes light, square and on the studio accent under a dark app theme', () => {
  document.documentElement.classList.add('dark');
  document.documentElement.style.colorScheme = 'dark';
  render(
    <div className="cad-editor">
      <div className="cad-feature-dialog">
        <fieldset>
          <label>
            <input type="checkbox" aria-label="Bone corners" /> Bone corners
          </label>
        </fieldset>
      </div>
    </div>
  );
  const box = screen.getByRole('checkbox', { name: 'Bone corners' });
  const style = getComputedStyle(box);
  expect(style.colorScheme).toBe('light');
  expect(style.accentColor).toBe('rgb(39, 98, 168)');
  expect(box.getBoundingClientRect().height).toBe(14);
});

it('greys a disabled checkbox label instead of dimming the whole control', () => {
  render(
    <div className="cad-editor">
      <label>
        <input type="checkbox" disabled aria-label="Partial fillet" /> Partial fillet
      </label>
      <button type="button" disabled>
        Measure
      </button>
    </div>
  );
  const label = screen.getByRole('checkbox', { name: 'Partial fillet' }).parentElement!;
  expect(getComputedStyle(label).color).toBe('rgb(119, 133, 154)');
  const button = screen.getByRole('button', { name: 'Measure' });
  expect(getComputedStyle(button).opacity).toBe('1');
  expect(getComputedStyle(button).color).toBe('rgb(119, 133, 154)');
});
