import { screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@vitest/browser/context';

function nextAnimationFrame() {
  return new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
}

/**
 * A Part Studio command as the toolbar offers it at the current width: its toolbar button when it fits, otherwise its
 * item in the More menu, which this opens.
 */
export async function studioCommand(name: string | RegExp): Promise<HTMLElement> {
  return waitFor(
    async () => {
      const group = screen.getByRole('group', { name: 'Part Studio features' });
      if (group.inert || group.hasAttribute('inert')) throw new Error('Part Studio features toolbar is inert');
      const features = within(group);
      const button = features.queryByRole('button', { name });
      if (button) {
        // Confirm the button stays connected across animation frames so ResizeObserver collapse into More cannot detach it mid-click.
        await nextAnimationFrame();
        await nextAnimationFrame();
        if (!button.isConnected || group.inert || group.hasAttribute('inert')) {
          throw new Error('Toolbar button detached during toolbar layout');
        }
        return button;
      }
      const more = features.getByRole('button', { name: /^More/ });
      if (more.getAttribute('aria-expanded') !== 'true') await userEvent.click(more);
      const menu = screen.getByRole('menu');
      const item = within(menu).getByRole('menuitem', { name });
      if (!item.isConnected) throw new Error('More menu item detached');
      return item;
    },
    { timeout: 10_000 }
  );
}

/** Closes the More menu, if open, after a test only looked at one of its commands. */
export async function closeStudioMenu() {
  if (screen.queryByRole('menu')) await userEvent.keyboard('{Escape}');
}
