import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { Button } from '@wbcnc/ui/components/button';
import { toast } from '@wbcnc/ui/components/sonner';
import { camKeys } from '@/cam/camQueries';
import { isDemoMode } from '@/lib/demo/demo-mode';
import { isDesktopApp } from '@/lib/desktop/is-desktop';
import { MessageSquare, TriangleAlert, X } from 'lucide-react';
import { agentApiClient, agentDraftsQueryKey, type AgentDraftSummary } from './agentApiClient';
import { useAgentAuthState } from './agentAuth';
import { importAgentDraftById } from './agentImport';
import { ConnectAgentsDialog } from './ConnectAgentsDialog';

const kWhen = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/** Lists pending `agent_drafts` ("Created from Chat") for the signed-in user with 1-click Open and Dismiss. */
export function AgentInbox({ onConnectAgents }: { onConnectAgents?: () => void }) {
  const auth = useAgentAuthState();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [connectOpen, setConnectOpen] = useState(false);

  const enabled = auth.isSignedIn && !isDemoMode() && !isDesktopApp();
  const { data: drafts } = useQuery({
    queryKey: agentDraftsQueryKey,
    queryFn: () => agentApiClient.listDrafts(),
    enabled,
    staleTime: 30_000,
  });

  const dismissMutation = useMutation({
    mutationFn: (id: string) => agentApiClient.updateDraftStatus(id, 'dismissed'),
    onMutate: async id => {
      await queryClient.cancelQueries({ queryKey: agentDraftsQueryKey });
      const previous = queryClient.getQueryData<AgentDraftSummary[]>(agentDraftsQueryKey);
      queryClient.setQueryData<AgentDraftSummary[]>(agentDraftsQueryKey, current => current?.filter(draft => draft.id !== id) ?? []);
      return { previous };
    },
    onError: (error, _id, context) => {
      if (context?.previous) queryClient.setQueryData(agentDraftsQueryKey, context.previous);
      toast.error(error instanceof Error ? error.message : 'Could not dismiss draft.');
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: agentDraftsQueryKey });
    },
  });

  if (!enabled) return null;

  const visibleDrafts = (drafts ?? []).filter(draft => draft.status !== 'dismissed');
  if (!visibleDrafts.length) return null;

  const openDraft = async (draft: AgentDraftSummary) => {
    if (openingId) return;
    setOpeningId(draft.id);
    try {
      const { job } = await importAgentDraftById(draft.id);
      queryClient.setQueryData(camKeys.job(job.id), job);
      void queryClient.invalidateQueries({ queryKey: camKeys.jobs });
      void queryClient.invalidateQueries({ queryKey: agentDraftsQueryKey });
      await navigate({ to: '/cam/$jobId/design', params: { jobId: job.id } });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Unable to open chat draft.');
    } finally {
      setOpeningId(null);
    }
  };

  return (
    <section aria-label="Created from Chat" className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-1.5 text-sm font-medium text-muted-foreground">
          <MessageSquare className="size-4" />
          Created from Chat
        </h2>
        <Button type="button" variant="ghost" size="sm" onClick={() => (onConnectAgents ? onConnectAgents() : setConnectOpen(true))}>
          Connect Chat Agents
        </Button>
      </div>
      <ConnectAgentsDialog open={connectOpen} onOpenChange={setConnectOpen} />
      <ul className="divide-y rounded-lg border">
        {visibleDrafts.map(draft => {
          const warningCount = Array.isArray(draft.warnings) ? draft.warnings.length : 0;
          const busy = openingId === draft.id || dismissMutation.isPending;
          const updatedAt = Date.parse(draft.updatedAt);
          return (
            <li key={draft.id} className="flex items-center gap-3 px-4 py-3">
              <div className="flex min-w-0 grow flex-col gap-0.5">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="truncate font-medium">{draft.title}</span>
                  {warningCount > 0 && (
                    <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-500/15 px-2 py-px text-xs text-amber-800 dark:text-amber-300">
                      <TriangleAlert className="size-3" /> {warningCount} {warningCount === 1 ? 'warning' : 'warnings'}
                    </span>
                  )}
                </div>
                {draft.summary && <p className="truncate text-xs text-muted-foreground">{draft.summary}</p>}
                {Number.isFinite(updatedAt) && <span className="text-[11px] text-muted-foreground">{kWhen.format(updatedAt)}</span>}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <Button size="sm" disabled={busy} onClick={() => void openDraft(draft)}>
                  {openingId === draft.id ? 'Opening…' : 'Open'}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={`Dismiss ${draft.title}`}
                  disabled={busy}
                  onClick={() => dismissMutation.mutate(draft.id)}>
                  <X className="size-4" />
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
