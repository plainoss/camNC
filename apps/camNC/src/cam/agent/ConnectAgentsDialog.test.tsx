import { cleanup, render, screen, within } from '@testing-library/react';
import { userEvent } from '@vitest/browser/context';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectAgentsDialog } from './ConnectAgentsDialog';
import { kDefaultMcpUrl, resolveMcpUrl } from './connectAgentsConfig';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ConnectAgentsDialog', () => {
  it('resolves the default MCP URL and allows overriding via VITE_MCP_URL', () => {
    expect(resolveMcpUrl(undefined)).toBe(kDefaultMcpUrl);
    expect(resolveMcpUrl('  https://preview-mcp.camnc.app/mcp  ')).toBe('https://preview-mcp.camnc.app/mcp');
  });

  it('copies the MCP URL and shows 3-step setup instructions for Claude, ChatGPT, Gemini, and Antigravity', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    render(<ConnectAgentsDialog open onOpenChange={() => {}} />);

    const dialog = await screen.findByRole('dialog', { name: 'Connect Chat Agents' });
    const urlInput = within(dialog).getByLabelText<HTMLInputElement>('Remote MCP Server URL');
    expect(urlInput.value).toBe('https://mcp.camnc.app/mcp');

    await userEvent.click(within(dialog).getByRole('button', { name: 'Copy URL' }));
    expect(writeText).toHaveBeenCalledWith('https://mcp.camnc.app/mcp');
    expect(within(dialog).getByRole('button', { name: 'Copied' })).toBeTruthy();

    for (const client of ['Claude', 'ChatGPT', 'Gemini', 'Antigravity'] as const) {
      await userEvent.click(within(dialog).getByRole('tab', { name: client }));
      const steps = within(dialog).getByRole('list', { name: `${client} setup steps` });
      expect(within(steps).getAllByRole('listitem')).toHaveLength(3);
      if (client === 'Gemini') {
        expect(steps.textContent).toContain('@camNC');
        expect(steps.textContent).toContain('Always allow');
      }
    }
  });
});
