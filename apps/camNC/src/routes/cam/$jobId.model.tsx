import { PageHeader } from '@/components/page-header';
import { CamPage } from '@/cam/CamPage';
import { camKeys, useCamJob, useCamModel, useSaveCamJob } from '@/cam/camQueries';
import { replaceModel } from '@/cam/jobDb';
import { deleteJobWithUndo } from '@/cam/pendingJobDeletions';
import { CamJobBar } from '@/cam/CamJobBar';
import { Hint } from '@/cam/Hint';
import { ModelViewport, type ModelView } from '@/viewport/ModelViewport';
import { ExplosionSlider } from '@/viewport/ExplosionSlider';
import { useExplodedView } from '@/viewport/useExplodedView';
import { PartInspector } from '@/viewport/PartInspector';
import { PartList } from '@/viewport/PartList';
import { pickModelFile, toastNotAModel } from '@/cam/openModelFile';
import { kModelFile } from '@/cam/jobDb';
import { useQueryClient } from '@tanstack/react-query';
import { createFileRoute, Link, Navigate, useNavigate, useParams } from '@tanstack/react-router';
import { Button } from '@wbcnc/ui/components/button';
import { LoadingSpinner } from '@wbcnc/ui/components/loading-spinner';
import { toast } from '@wbcnc/ui/components/sonner';
import { cn } from '@wbcnc/ui/lib/utils';
import { useState } from 'react';

export const Route = createFileRoute('/cam/$jobId/model')({
  component: ModelStep,
});

/** Step 1 of a CAM job: which bodies of the model become boards, how each lies, what was detected on it. */
function ModelStep() {
  const { jobId } = useParams({ from: '/cam/$jobId/model' });
  const { data: job, isPending: jobPending } = useCamJob(jobId);
  const model = useCamModel(job);
  const save = useSaveCamJob(job);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [selected, setSelected] = useState<string | null>(null);
  const [chosenView, setView] = useState<ModelView | null>(null);
  const [mobilePanel, setMobilePanel] = useState<'model' | 'parts'>('model');
  const view = chosenView ?? (job?.origin?.kind === 'sample' && job.origin.id === 'standing-shelf' ? 'assembled' : 'flat');

  const explosion = useExplodedView(view, setView);

  if (jobPending) return <Shell />;
  if (!job) return <Shell message="This job doesn't exist (any more)." />;
  if (job.design) return <Navigate to="/cam/$jobId/design" params={{ jobId }} replace />;

  const replace = async () => {
    try {
      const file = await pickModelFile();
      if (!file) return;
      if (!kModelFile.test(file.name)) return toastNotAModel(file.name);
      queryClient.setQueryData(camKeys.job(job.id), await replaceModel(job, file));
    } catch (error) {
      toast.error('Could not replace the model', { description: error instanceof Error ? error.message : String(error) });
      await queryClient.invalidateQueries({ queryKey: camKeys.job(job.id) });
    }
  };
  const remove = () => {
    deleteJobWithUndo(job, () => queryClient.invalidateQueries({ queryKey: camKeys.jobs }));
    void navigate({ to: '/cam' });
  };
  const milledById = new Map(job.parts.map(p => [p.id, p.milled]));
  const milled = (id: string) => milledById.get(id) ?? true;
  // Nothing to arrange: the model can't be read, or every part is unticked.
  const nextBlocked = model.isError
    ? 'The model could not be read: there are no parts to arrange.'
    : model.data && !model.data.parts.some(p => milled(p.id))
      ? 'No part is milled: tick at least one part to arrange it on boards.'
      : null;
  const bar = (
    <CamJobBar
      job={job}
      actions={
        <>
          <Hint text="Open a new version of the model (STEP or STL). The job keeps its boards and settings.">
            <Button size="sm" variant="outline" onClick={() => void replace()}>
              Replace model…
            </Button>
          </Hint>
          {nextBlocked ? (
            <Hint text={nextBlocked} wrap>
              <Button size="sm" disabled>
                Next: Boards
              </Button>
            </Hint>
          ) : (
            <Button size="sm" asChild>
              <Link to="/cam/$jobId/boards" params={{ jobId: job.id }}>
                Next: Boards
              </Link>
            </Button>
          )}
        </>
      }
    />
  );

  if (model.isError)
    return (
      <Shell bar={bar}>
        <div role="alert" className="m-8 flex max-w-xl flex-col gap-3 rounded-lg border border-destructive/40 bg-destructive/5 p-4">
          <p className="font-medium">This model could not be read</p>
          <p className="text-sm text-muted-foreground">{model.error.message}</p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={() => void replace()}>
              Open another file…
            </Button>
            <Button size="sm" variant="ghost" onClick={remove}>
              Delete job
            </Button>
          </div>
        </div>
      </Shell>
    );
  if (!model.data)
    return (
      <Shell bar={bar}>
        <div className="flex flex-1 flex-col items-center justify-center gap-3 text-muted-foreground">
          <LoadingSpinner />
          <p>Reading {job.fileName}…</p>
          <p className="text-xs">The first model loads the CAD kernel (2.3 MB).</p>
        </div>
      </Shell>
    );

  const { parts, meshes } = model.data;
  const part = parts.find(p => p.id === selected) ?? parts.find(p => milled(p.id)) ?? parts[0];
  const setMilled = (id: string, value: boolean) =>
    save.mutate({ ...job, parts: job.parts.map(p => (p.id === id ? { ...p, milled: value } : p)) });
  // From the inspector and the part list alike: empty goes back to the model's name.
  const rename = (id: string, name: string) =>
    save.mutate({
      ...job,
      parts: job.parts.map(p => (p.id === id ? { ...p, name: name || (parts.find(x => x.id === id)?.modelName ?? p.name) } : p)),
    });

  return (
    <Shell bar={bar}>
      {job.replaceWarning && (
        <div role="alert" className="flex items-start gap-3 border-b border-amber-500/40 bg-amber-500/10 px-4 py-2 text-sm">
          <p className="grow">{job.replaceWarning}</p>
          <Button size="sm" variant="ghost" onClick={() => save.mutate({ ...job, replaceWarning: undefined })}>
            Dismiss
          </Button>
        </div>
      )}
      <div className="flex items-center justify-between gap-2 border-b border-outline-variant/60 bg-surface-container-low px-3 py-1.5 md:hidden">
        <div role="group" aria-label="Workspace view" className="inline-flex rounded-lg border border-outline-variant bg-surface p-0.5">
          <button
            type="button"
            aria-pressed={mobilePanel === 'model'}
            onClick={() => setMobilePanel('model')}
            className={cn(
              'min-h-7 rounded-md px-3 text-xs font-medium transition-colors',
              mobilePanel === 'model'
                ? 'bg-secondary-container text-on-secondary-container'
                : 'text-on-surface-variant hover:text-on-surface'
            )}>
            3D Model
          </button>
          <button
            type="button"
            aria-pressed={mobilePanel === 'parts'}
            onClick={() => setMobilePanel('parts')}
            className={cn(
              'min-h-7 rounded-md px-3 text-xs font-medium transition-colors',
              mobilePanel === 'parts'
                ? 'bg-secondary-container text-on-secondary-container'
                : 'text-on-surface-variant hover:text-on-surface'
            )}>
            Parts ({parts.length})
          </button>
        </div>
        {part && (
          <button
            type="button"
            onClick={() => setMobilePanel(mobilePanel === 'parts' ? 'model' : 'parts')}
            className="min-h-7 min-w-0 truncate rounded-full bg-surface-container px-2.5 text-xs text-on-surface-variant hover:text-on-surface">
            {part.name}
          </button>
        )}
      </div>
      <div className="grid flex-1 grid-cols-1 md:min-h-0 md:grid-cols-[320px_1fr_300px]">
        <div className={cn('flex min-h-0 flex-col md:order-none md:contents', mobilePanel === 'parts' ? 'order-1' : 'order-2')}>
          <PartList
            parts={parts}
            selectedId={part?.id ?? null}
            milled={milled}
            onSelect={setSelected}
            onMilledChange={setMilled}
            onRename={rename}
          />
        </div>
        <main
          className={cn(
            'relative order-1 flex h-[56dvh] min-h-[320px] flex-col bg-muted/30 md:order-none md:h-auto',
            mobilePanel !== 'model' && 'hidden md:flex'
          )}>
          <div className="flex flex-wrap items-center gap-2 px-4 py-3">
            <div role="group" aria-label="View" className="flex shrink-0 overflow-hidden rounded-md border">
              {(['assembled', 'exploded', 'flat'] as ModelView[]).map(v => (
                <Hint key={v} text={kViewHints[v]} side="bottom">
                  <button
                    aria-pressed={view === v}
                    onClick={() => explosion.chooseView(v)}
                    className={cn('h-8 whitespace-nowrap px-3 text-sm', view === v ? 'bg-muted font-medium' : 'text-muted-foreground')}>
                    {kViewNames[v]}
                  </button>
                </Hint>
              ))}
            </div>
            {view === 'exploded' && <ExplosionSlider progress={explosion.progress} onChange={explosion.scrub} />}
            <span className="grow" />
            <span className="text-xs text-muted-foreground">
              {view === 'flat' ? 'Each part is turned so its machined side faces up. ' : ''}Right-drag to turn, middle-drag to pan.
            </span>
          </div>
          <div className="min-h-[260px] flex-1 md:min-h-0">
            <ModelViewport
              meshes={meshes}
              parts={parts}
              view={explosion.modelView}
              explosionProgress={explosion.progress}
              selectedId={part?.id ?? null}
              milled={milled}
              onSelect={setSelected}
            />
          </div>
        </main>
        {part && (
          <div className="order-3 flex min-h-0 flex-col md:order-none md:contents">
            <PartInspector
              part={part}
              milled={milled(part.id)}
              onMilledChange={v => setMilled(part.id, v)}
              onRename={name => rename(part.id, name)}
            />
          </div>
        )}
      </div>
    </Shell>
  );
}

const kViewNames: Record<ModelView, string> = { assembled: 'As modeled', exploded: 'Exploded', flat: 'Laid flat' };
const kViewHints: Record<ModelView, string> = {
  assembled: 'The parts where they sit in your model.',
  exploded: 'The parts pulled apart from the middle, so you can see how they fit together.',
  flat: 'Each part turned so its machined side faces up, the way it lies on the board.',
};

function Shell({ bar, message, children }: { bar?: React.ReactNode; message?: string; children?: React.ReactNode }) {
  return (
    <CamPage className="min-h-full flex-1 md:h-dvh">
      {bar ?? <PageHeader title="Projects" />}
      {message && <p className="m-8 text-muted-foreground">{message}</p>}
      {children}
    </CamPage>
  );
}
