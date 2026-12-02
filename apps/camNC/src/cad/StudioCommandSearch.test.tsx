import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { userEvent } from '@vitest/browser/context';
import { afterEach, expect, it, vi } from 'vitest';
import { StudioCommandSearch } from './StudioCommandSearch';
import { resolveStudioSearchCommand } from './studioSearchCommands';
import './cad.css';

afterEach(cleanup);

it('lists both pattern kinds as unavailable, and keeps Enter and clicks from choosing them, when the existing command requires a selected part', async () => {
  const onCommand = vi.fn(),
    onClose = vi.fn();
  render(
    <StudioCommandSearch
      disabled={{ pattern: 'Select a part first' }}
      workspace={{ current: null }}
      onOpenChange={onClose}
      onCommand={onCommand}
    />
  );
  const input = screen.getByRole('combobox', { name: 'Search tools' });
  for (const [query, label] of [
    ['linear pattern', 'Linear pattern'],
    ['circular pattern', 'Circular pattern'],
  ]) {
    await userEvent.fill(input, query);
    // Listed, greyed, with why it can't be chosen yet.
    const option = screen.getByRole('option', { name: label });
    expect(option).toHaveAttribute('aria-disabled', 'true');
    expect(option).toHaveAttribute('title', 'Select a part first');
    expect(screen.getByText('Select a part first', { selector: '.cad-command-description p' })).toBeVisible();
    await userEvent.keyboard('{Enter}');
    fireEvent.click(option);
  }
  expect(onCommand).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
});

it('resolves only known studio commands, keeping explicit part-pattern IDs separate from sketch tools', () => {
  expect(resolveStudioSearchCommand('linearPartPattern')).toEqual({ command: 'pattern', initialPatternKind: 'linear' });
  expect(resolveStudioSearchCommand('circularPartPattern')).toEqual({ command: 'pattern', initialPatternKind: 'circular' });
  expect(resolveStudioSearchCommand('pattern')).toEqual({ command: 'pattern' });
  expect(resolveStudioSearchCommand('extrude')).toEqual({ command: 'extrude' });
  expect(resolveStudioSearchCommand('circularPattern')).toBeUndefined();
  expect(resolveStudioSearchCommand('line')).toBeUndefined();
});
