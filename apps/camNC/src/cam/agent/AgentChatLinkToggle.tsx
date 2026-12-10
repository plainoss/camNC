import { isDemoMode } from '@/lib/demo/demo-mode';
import { isDesktopApp } from '@/lib/desktop/is-desktop';
import { Link2 } from 'lucide-react';
import { setChatLinkEnabled, useAgentBridgeStatus, useChatLinkEnabled } from './agentBridgeStore';

/** Part Studio toolbar toggle allowing connected chat agents to read snapshots of the open design. */
export function AgentChatLinkToggle({ documentId, disabled }: { documentId: string; disabled?: boolean }) {
  const linked = useChatLinkEnabled(documentId);
  const bridgeStatus = useAgentBridgeStatus();
  if (isDemoMode() || isDesktopApp()) return null;

  const liveConnected = linked && bridgeStatus === 'connected';
  const title = liveConnected
    ? 'Chat link active — connected chat agents can read and suggest edits to this design'
    : linked
      ? 'Linked to Chat: connected chat agents can inspect a snapshot of this design'
      : 'Chat link: opt in to let your connected chat agent inspect this open design';

  return (
    <button
      type="button"
      className="cad-studio-command cad-chat-link-toggle"
      aria-label="Chat link"
      aria-pressed={linked}
      data-bridge-connected={liveConnected ? 'true' : undefined}
      disabled={disabled}
      title={title}
      onClick={() => setChatLinkEnabled(documentId, !linked)}>
      <Link2 className="size-3.5" aria-hidden="true" />
      <span>Chat link</span>
      {liveConnected && (
        <span aria-hidden="true" data-testid="chat-link-live-dot" className="inline-block size-2 shrink-0 rounded-full bg-emerald-500" />
      )}
    </button>
  );
}
