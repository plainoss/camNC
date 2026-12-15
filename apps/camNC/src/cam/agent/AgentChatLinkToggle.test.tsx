import { createPlateDocument } from '@wbcnc/cad';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@vitest/browser/context';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isChatLinkEnabled, resetAgentBridgeStore, setActiveBridgeDesign, setAgentBridgeStatus } from './agentBridgeStore';
import { AgentChatLinkToggle } from './AgentChatLinkToggle';

beforeEach(() => {
  resetAgentBridgeStore();
});

afterEach(() => {
  cleanup();
  resetAgentBridgeStore();
});

describe('AgentChatLinkToggle', () => {
  it('defaults non-agent designs to off and shows the live indicator only when linked and connected', async () => {
    const doc = createPlateDocument({ name: 'Hand Plate' });
    setActiveBridgeDesign({
      jobId: 'job-hand',
      isAgentOrigin: false,
      document: doc,
      isBlank: false,
      getSnapshot: () => doc,
    });

    render(<AgentChatLinkToggle documentId={doc.id} />);
    const toggle = screen.getByRole('button', { name: 'Chat link' });

    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByTestId('chat-link-live-dot')).toBeNull();
    expect(toggle.getAttribute('title')).toBe('Chat link: opt in to let your connected chat agent inspect this open design');

    // Connecting the bridge alone does not enable Chat link or show the green dot on a non-agent design.
    act(() => setAgentBridgeStatus('connected'));
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByTestId('chat-link-live-dot')).toBeNull();

    // Enabling Chat link while connected reveals the green dot and active tooltip.
    await userEvent.click(toggle);
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(toggle.getAttribute('data-bridge-connected')).toBe('true');
    expect(screen.getByTestId('chat-link-live-dot')).toBeTruthy();
    expect(toggle.getAttribute('title')).toBe('Chat link active — connected chat agents can read and suggest edits to this design');

    // Disconnecting hides the live dot while keeping the user opt-in pressed.
    act(() => setAgentBridgeStatus('disconnected'));
    await waitFor(() => expect(toggle.getAttribute('data-bridge-connected')).toBeNull());
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByTestId('chat-link-live-dot')).toBeNull();
  });

  it('auto-enables for agent-origin jobs, respects manual toggle-off, and never leaks onto non-agent jobs', async () => {
    const agentDoc = createPlateDocument({ name: '10cm Dollhouse' });
    const normalDoc = createPlateDocument({ name: 'Manual Shelf' });
    setAgentBridgeStatus('connected');

    setActiveBridgeDesign({
      jobId: 'job-agent',
      sessionId: 'sess-agent',
      isAgentOrigin: true,
      document: agentDoc,
      isBlank: false,
      getSnapshot: () => agentDoc,
    });

    const view = render(<AgentChatLinkToggle documentId={agentDoc.id} />);
    const toggle = screen.getByRole('button', { name: 'Chat link' });
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('chat-link-live-dot')).toBeTruthy();
    expect(isChatLinkEnabled(agentDoc.id)).toBe(true);

    // Switching to a non-agent design resets Chat link to false and removes the indicator.
    act(() =>
      setActiveBridgeDesign({
        jobId: 'job-manual',
        isAgentOrigin: false,
        document: normalDoc,
        isBlank: false,
        getSnapshot: () => normalDoc,
      })
    );
    view.rerender(<AgentChatLinkToggle documentId={normalDoc.id} />);
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByTestId('chat-link-live-dot')).toBeNull();
    expect(isChatLinkEnabled(normalDoc.id)).toBe(false);

    // Even if a non-agent job reuses the same document ID, it does not inherit the agent job's auto-link.
    act(() =>
      setActiveBridgeDesign({
        jobId: 'job-reimported',
        isAgentOrigin: false,
        document: agentDoc,
        isBlank: false,
        getSnapshot: () => agentDoc,
      })
    );
    view.rerender(<AgentChatLinkToggle documentId={agentDoc.id} />);
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(isChatLinkEnabled(agentDoc.id)).toBe(false);

    // Returning to the agent job restores auto-link, and manual toggle-off persists across re-renders for that job.
    act(() =>
      setActiveBridgeDesign({
        jobId: 'job-agent',
        sessionId: 'sess-agent',
        isAgentOrigin: true,
        document: agentDoc,
        isBlank: false,
        getSnapshot: () => agentDoc,
      })
    );
    await waitFor(() => expect(toggle.getAttribute('aria-pressed')).toBe('true'));

    await userEvent.click(toggle);
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByTestId('chat-link-live-dot')).toBeNull();

    act(() =>
      setActiveBridgeDesign({
        jobId: 'job-agent',
        sessionId: 'sess-agent',
        isAgentOrigin: true,
        document: agentDoc,
        isBlank: false,
        getSnapshot: () => agentDoc,
      })
    );
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
  });
});
