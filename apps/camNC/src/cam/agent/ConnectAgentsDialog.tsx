import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '@wbcnc/ui/components/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@wbcnc/ui/components/dialog';
import { Check, Copy } from 'lucide-react';
import { kChatAgentGuides, resolveMcpUrl, type ChatAgentClientId } from './connectAgentsConfig';

/** Reusable panel displaying the remote MCP endpoint URL and 3-step client setup guides. */
export function ConnectAgentsPanel({ mcpUrl = resolveMcpUrl() }: { mcpUrl?: string }) {
  const urlInputId = useId();
  const [selectedClient, setSelectedClient] = useState<ChatAgentClientId>('claude');
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  const resetTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(resetTimer.current), []);

  const copyUrl = async () => {
    setCopyError(null);
    try {
      await navigator.clipboard.writeText(mcpUrl);
      setCopied(true);
      clearTimeout(resetTimer.current);
      resetTimer.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopyError('Could not copy automatically. Copy the URL from the box above.');
    }
  };

  const activeGuide = kChatAgentGuides.find(guide => guide.id === selectedClient) ?? kChatAgentGuides[0]!;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-1.5">
        <label htmlFor={urlInputId} className="text-xs font-medium text-muted-foreground">
          Remote MCP Server URL
        </label>
        <div className="flex items-center gap-2">
          <input
            id={urlInputId}
            type="text"
            readOnly
            value={mcpUrl}
            onFocus={event => event.currentTarget.select()}
            className="min-w-0 flex-1 rounded-md border bg-muted/40 px-2.5 py-1.5 font-mono text-xs"
          />
          <Button type="button" size="sm" variant="outline" onClick={() => void copyUrl()}>
            {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
            {copied ? 'Copied' : 'Copy URL'}
          </Button>
        </div>
        {copyError && (
          <p role="alert" className="text-xs text-destructive">
            {copyError}
          </p>
        )}
      </div>

      <div className="flex flex-col gap-2">
        <div role="tablist" aria-label="Chat clients" className="flex flex-wrap gap-1.5">
          {kChatAgentGuides.map(guide => (
            <Button
              key={guide.id}
              type="button"
              role="tab"
              size="sm"
              variant={selectedClient === guide.id ? 'default' : 'outline'}
              aria-selected={selectedClient === guide.id}
              onClick={() => setSelectedClient(guide.id)}>
              {guide.label}
            </Button>
          ))}
        </div>

        <ol aria-label={`${activeGuide.label} setup steps`} className="list-decimal space-y-1.5 pl-5 text-sm text-muted-foreground">
          {activeGuide.steps.map(step => (
            <li key={step}>{step}</li>
          ))}
        </ol>
      </div>
    </div>
  );
}

/** Modal dialog for connecting external MCP chat agents (Claude, ChatGPT, Gemini, Antigravity) to camNC. */
export function ConnectAgentsDialog({
  open,
  onOpenChange,
  mcpUrl,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mcpUrl?: string;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg" onKeyDown={event => event.stopPropagation()}>
        <DialogHeader>
          <DialogTitle>Connect Chat Agents</DialogTitle>
          <DialogDescription>
            Design woodworking parts in Claude, ChatGPT, Gemini, or Antigravity and open or review them live in camNC.
          </DialogDescription>
        </DialogHeader>
        <ConnectAgentsPanel mcpUrl={mcpUrl} />
      </DialogContent>
    </Dialog>
  );
}
