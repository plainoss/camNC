import { createPlateDocument } from '@wbcnc/cad';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { page, userEvent } from '@vitest/browser/context';
import '@/style.css';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { isChatLinkEnabled, resetAgentBridgeStore, setAgentBridgeStatus } from '@/cam/agent/agentBridgeStore';
import { setDemoModeForTest } from '@/lib/demo/demo-mode';
import { AssistantDock } from './Dock';
import { defaultProvider, rememberAssistantCredentials } from '@/lib/ai/keyStore';

beforeEach(() => {
  setDemoModeForTest(false);
  rememberAssistantCredentials(null);
  resetAgentBridgeStore();
});

afterEach(() => {
  cleanup();
  document.documentElement.classList.remove('dark');
  setDemoModeForTest(false);
  rememberAssistantCredentials(null);
  resetAgentBridgeStore();
});

function renderDock() {
  const doc = createPlateDocument();
  return {
    doc,
    ...render(
      <div className="cad-editor" style={{ width: 'min(960px, 100vw)', height: 760, position: 'relative' }}>
        <AssistantDock
          proposal={null}
          onCheckedProposal={() => {}}
          onDiscardProposal={() => {}}
          document={doc}
          onProposal={() => {}}
          onClose={() => {}}
        />
      </div>
    ),
  };
}

it('promotes Chat link on first run, toggles cleanly, keeps unique label IDs, and collapses BYO API key', async () => {
  const { doc, container } = renderDock();
  const setupEl = container.querySelector<HTMLElement>('.cad-assistant-setup')!;
  const setup = within(setupEl);

  expect(setup.getByText('RECOMMENDED · NO API KEY')).toBeDefined();
  expect(setup.getByRole('heading', { name: 'Use Claude, ChatGPT, or Gemini' })).toBeDefined();

  // Unique useId() per mounted ConnectAgentsPanel: clicking the label focuses the visible dock input, not the closed dialog.
  const urlInput = setup.getByLabelText<HTMLInputElement>('Remote MCP Server URL');
  expect(urlInput.value).toBe('https://mcp.camnc.app/mcp');
  await userEvent.click(setup.getByText('Remote MCP Server URL'));
  expect(document.activeElement).toBe(urlInput);

  const toggle = setup.getByRole('button', { name: /Enable Chat link for this design/i });
  expect(toggle.getAttribute('aria-pressed')).toBe('false');
  await userEvent.click(toggle);
  expect(isChatLinkEnabled(doc.id)).toBe(true);

  const enabled = setup.getByRole('button', { name: /Chat link enabled for this design/i });
  expect(enabled.getAttribute('aria-pressed')).toBe('true');

  setAgentBridgeStatus('connected');
  await waitFor(() => {
    expect(setup.getByRole('button', { name: /Chat link active/i })).toBeDefined();
    expect(setup.getByTestId('assistant-chat-link-dot')).toBeDefined();
  });

  // Toggling back off disables Chat link again.
  await userEvent.click(setup.getByRole('button', { name: /Chat link active/i }));
  expect(isChatLinkEnabled(doc.id)).toBe(false);
  expect(setup.getByRole('button', { name: /Enable Chat link for this design/i }).getAttribute('aria-pressed')).toBe('false');

  // Disclosure stays collapsed until activated via keyboard or click.
  const summary = setup.getByText('Or connect your own API key (built-in chat)');
  const details = summary.closest('details')!;
  expect(details.open).toBe(false);
  expect(within(details).getByLabelText('API key').checkVisibility()).toBe(false);

  summary.focus();
  await userEvent.keyboard('{Enter}');
  await waitFor(() => {
    expect(details.open).toBe(true);
    expect(within(details).getByLabelText('API key').checkVisibility()).toBe(true);
  });
});

it('keeps Connection as default settings tab, switches to Chat link via promo, and toggles Chat link there', async () => {
  rememberAssistantCredentials({ config: { ...defaultProvider, model: 'recorded' }, key: 'recorded-key' });
  const { doc } = renderDock();

  await userEvent.click(screen.getByRole('button', { name: 'Assistant settings' }));
  const connectionRegion = screen.getByRole('region', { name: 'Connection' });
  expect(within(connectionRegion).getByLabelText('API key')).toBeDefined();

  await userEvent.click(within(connectionRegion).getByRole('button', { name: /Prefer no API key\?/i }));

  const chatLinkRegion = screen.getByRole('region', { name: 'Chat link' });
  expect(chatLinkRegion.hidden).toBe(false);
  expect(within(chatLinkRegion).getByRole('heading', { name: 'Use Claude, ChatGPT, or Gemini' })).toBeDefined();
  await userEvent.click(within(chatLinkRegion).getByRole('button', { name: /Enable Chat link for this design/i }));
  expect(isChatLinkEnabled(doc.id)).toBe(true);
});

it('maintains high text contrast under dark root theme and avoids horizontal overflow on narrow viewports', async () => {
  const original = { width: window.innerWidth, height: window.innerHeight };
  try {
    document.documentElement.classList.add('dark');
    const { container } = renderDock();
    const setupEl = container.querySelector<HTMLElement>('.cad-assistant-setup')!;
    const setup = within(setupEl);

    const labelColor = getComputedStyle(setup.getByText('Remote MCP Server URL')).color;
    expect(labelColor).toBe('rgb(82, 105, 106)');

    await page.viewport(360, 740);
    await waitFor(() => {
      const dock = screen.getByRole('complementary', { name: 'Design assistant' });
      expect(dock.clientWidth).toBeLessThanOrEqual(360);
      expect(dock.scrollWidth).toBeLessThanOrEqual(dock.clientWidth + 1);
    });
  } finally {
    await page.viewport(original.width, original.height);
  }
});

it('falls back directly to ProviderSettings and hides Chat link promotions in demo mode', async () => {
  setDemoModeForTest(true);
  const { container } = renderDock();

  expect(container.querySelector('.cad-assistant-setup')).toBeNull();
  expect(screen.getByRole('heading', { name: 'Connect an AI provider' })).toBeDefined();

  await userEvent.click(screen.getByRole('button', { name: 'Assistant settings' }));
  expect(screen.queryByRole('button', { name: 'Chat link' })).toBeNull();
  expect(screen.queryByRole('button', { name: /Prefer no API key\?/i })).toBeNull();
});
