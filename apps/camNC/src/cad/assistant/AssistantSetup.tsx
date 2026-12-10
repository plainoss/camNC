import { ConnectAgentsPanel } from '@/cam/agent/ConnectAgentsDialog';
import { setChatLinkEnabled, useAgentBridgeStatus, useChatLinkEnabled } from '@/cam/agent/agentBridgeStore';
import { isDemoMode } from '@/lib/demo/demo-mode';
import { isDesktopApp } from '@/lib/desktop/is-desktop';
import { Link2 } from 'lucide-react';
import { ProviderSettings } from '@/lib/ai/ProviderSettings';
import type { AssistantCredentials } from '@/lib/ai/keyStore';
import './assistantSetup.css';

/** Promotes Remote MCP + Chat link setup and lets users enable live open-design sync for this document. */
export function ChatLinkSetup({ documentId }: { documentId: string }) {
  const linked = useChatLinkEnabled(documentId);
  const bridgeStatus = useAgentBridgeStatus();
  const liveConnected = linked && bridgeStatus === 'connected';
  const statusLabel = liveConnected
    ? 'Chat link active · connected agents can read & edit this design'
    : linked
      ? 'Chat link enabled for this design'
      : 'Enable Chat link for this design';

  return (
    <div className="cad-assistant-setup-card">
      <div className="cad-assistant-heading">
        <span className="cad-assistant-eyebrow">RECOMMENDED · NO API KEY</span>
        <h3>Use Claude, ChatGPT, or Gemini</h3>
        <p>
          Design directly in your existing chat app without an API key, and sync live updates into this studio with{' '}
          <strong>Chat link</strong>.
        </p>
      </div>

      <button
        type="button"
        className="cad-assistant-chat-link-btn"
        aria-pressed={linked}
        data-linked={linked ? 'true' : undefined}
        onClick={() => setChatLinkEnabled(documentId, !linked)}>
        <Link2 className="size-3.5 shrink-0" aria-hidden="true" />
        <span>{statusLabel}</span>
        {liveConnected && (
          <span
            aria-hidden="true"
            data-testid="assistant-chat-link-dot"
            className="inline-block size-2 shrink-0 rounded-full bg-emerald-500"
          />
        )}
      </button>

      <ConnectAgentsPanel />
    </div>
  );
}

/** First-run setup in the Design Assistant dock: Chat link first, optional BYO API key in a collapsed disclosure. */
export function AssistantSetup({
  documentId,
  value,
  onSave,
}: {
  documentId: string;
  value: AssistantCredentials | null;
  onSave: (value: AssistantCredentials | null) => void;
}) {
  if (isDemoMode() || isDesktopApp()) {
    return <ProviderSettings value={value} onSave={onSave} />;
  }

  return (
    <div className="cad-assistant-setup">
      <ChatLinkSetup documentId={documentId} />
      <details className="cad-assistant-api-disclosure">
        <summary>Or connect your own API key (built-in chat)</summary>
        <div className="cad-assistant-api-disclosure-body">
          <ProviderSettings value={value} onSave={onSave} />
        </div>
      </details>
    </div>
  );
}
