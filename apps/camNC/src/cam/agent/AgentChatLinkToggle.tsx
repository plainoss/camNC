import { isDemoMode } from '@/lib/demo/demo-mode';
import { isDesktopApp } from '@/lib/desktop/is-desktop';
import { Link2 } from 'lucide-react';
import { setChatLinkEnabled, useChatLinkEnabled } from './agentBridgeStore';

/** Opt-in Part Studio toolbar toggle allowing connected chat agents to read snapshots of the open design. */
export function AgentChatLinkToggle({ documentId, disabled }: { documentId: string; disabled?: boolean }) {
  const linked = useChatLinkEnabled(documentId);
  if (isDemoMode() || isDesktopApp()) return null;

  return (
    <button
      type="button"
      className="cad-studio-command cad-chat-link-toggle"
      aria-label="Chat link"
      aria-pressed={linked}
      disabled={disabled}
      title={
        linked
          ? 'Linked to Chat: connected chat agents can inspect a snapshot of this design'
          : 'Chat link: opt in to let your connected chat agent inspect this open design'
      }
      onClick={() => setChatLinkEnabled(documentId, !linked)}>
      <Link2 className="size-3.5" aria-hidden="true" />
      <span>Chat link</span>
    </button>
  );
}
