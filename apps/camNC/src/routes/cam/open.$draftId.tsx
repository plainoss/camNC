import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SignInButton, useAuth } from '@clerk/clerk-react';
import { useQueryClient } from '@tanstack/react-query';
import { createFileRoute, Link, useNavigate, useParams } from '@tanstack/react-router';
import { Button } from '@wbcnc/ui/components/button';
import { CamPage } from '@/cam/CamPage';
import { camKeys } from '@/cam/camQueries';
import { createAgentApiClient } from '@/cam/agent/agentApiClient';
import { importAgentDraftById } from '@/cam/agent/agentImport';
import { PageHeader } from '@/components/page-header';
import { isDemoMode } from '@/lib/demo/demo-mode';
import { isDesktopApp } from '@/lib/desktop/is-desktop';
import { LogIn, RefreshCw } from 'lucide-react';

export const Route = createFileRoute('/cam/open/$draftId')({
  component: OpenAgentDraftRoute,
});

function OpenAgentDraftRoute() {
  const { draftId } = useParams({ from: '/cam/open/$draftId' });
  if (isDemoMode() || isDesktopApp()) {
    return (
      <CamPage className="h-app">
        <PageHeader title="Open chat design" />
        <div className="mx-auto flex w-full max-w-md flex-col gap-4 p-6">
          <p className="text-sm text-muted-foreground">Opening designs from chat requires a signed-in camNC web session.</p>
          <Button variant="outline" asChild className="self-start">
            <Link to="/cam">Back to Projects</Link>
          </Button>
        </div>
      </CamPage>
    );
  }
  return <ClerkOpenAgentDraft draftId={draftId} />;
}

function ClerkOpenAgentDraft({ draftId }: { draftId: string }) {
  const { isLoaded, isSignedIn, getToken } = useAuth();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<'loading' | 'error'>('loading');
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const inFlight = useRef<string | null>(null);

  const client = useMemo(() => createAgentApiClient(() => getToken()), [getToken]);

  const runImport = useCallback(async () => {
    const runKey = `${draftId}:${attempt}`;
    if (inFlight.current === runKey) return;
    inFlight.current = runKey;
    setStatus('loading');
    setError(null);
    try {
      const { job } = await importAgentDraftById(draftId, { client });
      queryClient.setQueryData(camKeys.job(job.id), job);
      void queryClient.invalidateQueries({ queryKey: camKeys.jobs });
      void queryClient.invalidateQueries({ queryKey: ['agent', 'drafts'] });
      await navigate({ to: '/cam/$jobId/design', params: { jobId: job.id }, replace: true });
    } catch (cause) {
      if (inFlight.current !== runKey) return;
      setStatus('error');
      setError(cause instanceof Error ? cause.message : 'Unable to open this chat draft.');
    }
  }, [attempt, client, draftId, navigate, queryClient]);

  useEffect(() => {
    if (!isLoaded || !isSignedIn) return;
    void runImport();
  }, [isLoaded, isSignedIn, runImport]);

  return (
    <CamPage className="h-app">
      <PageHeader title="Open chat design" />
      <div className="mx-auto flex w-full max-w-md flex-col gap-4 p-6">
        {!isLoaded ? (
          <p role="status" className="text-sm text-muted-foreground">
            Checking sign-in…
          </p>
        ) : !isSignedIn ? (
          <div className="flex flex-col gap-4 rounded-xl border p-6">
            <h2 className="text-lg font-medium">Sign in to open chat design</h2>
            <p className="text-sm text-muted-foreground">
              Sign in with the camNC account linked to your chat assistant to import this design into your browser.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <SignInButton mode="modal" forceRedirectUrl={`/cam/open/${encodeURIComponent(draftId)}`}>
                <Button>
                  <LogIn className="size-4" />
                  Sign in
                </Button>
              </SignInButton>
              <Button variant="ghost" asChild>
                <Link to="/cam">Back to Projects</Link>
              </Button>
            </div>
          </div>
        ) : status === 'error' ? (
          <div role="alert" className="flex flex-col gap-4 rounded-xl border border-destructive/40 p-6">
            <h2 className="text-lg font-medium">Could not open chat design</h2>
            <p className="text-sm text-muted-foreground">{error}</p>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="outline"
                onClick={() => {
                  inFlight.current = null;
                  setAttempt(count => count + 1);
                }}>
                <RefreshCw className="size-4" />
                Try again
              </Button>
              <Button variant="ghost" asChild>
                <Link to="/cam">Back to Projects</Link>
              </Button>
            </div>
          </div>
        ) : (
          <p role="status" className="text-sm text-muted-foreground">
            Opening design from Chat…
          </p>
        )}
      </div>
    </CamPage>
  );
}
