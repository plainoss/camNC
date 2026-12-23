import { zodValidator } from '@tanstack/zod-adapter';
import { z } from 'zod';
import { AgentInbox } from '@/cam/agent/AgentInbox';
import { SampleProjectCard } from '@/cam/samples/SampleProjectCard';
import { PageHeader } from '@/components/page-header';
import { CamPage } from '@/cam/CamPage';
import { RenameProjectDialog } from '@/cam/RenameProjectDialog';
import { camKeys, useCamJobs } from '@/cam/camQueries';
import { createCarvingJob, createDesignJob, kDesignFile, kModelFile, renameCamJob } from '@/cam/jobDb';
import { deleteJobWithUndo, useHiddenJobIds } from '@/cam/pendingJobDeletions';
import { createJobFromFile, firstStage, pickModelFile, toastNotAModel } from '@/cam/openModelFile';
import { useQueryClient } from '@tanstack/react-query';
import { createFileRoute, Link, useNavigate, useSearch } from '@tanstack/react-router';
import { Button } from '@wbcnc/ui/components/button';
import { toast } from '@wbcnc/ui/components/sonner';
import { FileUp, Pencil, PencilRuler, Trash2, TriangleAlert, Type } from 'lucide-react';
import { useState } from 'react';

export const Route = createFileRoute('/cam/')({
  component: CamIndex,
  validateSearch: zodValidator(
    z.object({ sample: z.enum(['standing-shelf', 'pocket-tray']).optional(), notice: z.enum(['rehearsal-expired']).optional() })
  ),
});

const kWhen = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/** CAM jobs: one per model file. Drop a STEP/STL anywhere (or pick one) to start a new one. */
function CamIndex() {
  const navigate = useNavigate();
  const { sample, notice } = useSearch({ from: '/cam/' });
  const queryClient = useQueryClient();
  const hidden = useHiddenJobIds();
  const jobs = useCamJobs().data?.filter(job => !hidden.has(job.id));
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);

  const rename = async (id: string, name: string) => {
    await renameCamJob(id, name);
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: camKeys.jobs }),
      queryClient.invalidateQueries({ queryKey: camKeys.job(id) }),
    ]);
  };

  const open = async () => {
    const file = await pickModelFile();
    if (!file) return;
    if (!kModelFile.test(file.name) && !kDesignFile.test(file.name)) return toastNotAModel(file.name);
    try {
      const job = await createJobFromFile(file);
      void queryClient.invalidateQueries({ queryKey: camKeys.jobs });
      void navigate({ to: firstStage(job), params: { jobId: job.id } });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    }
  };

  const remove = (id: string, name: string) =>
    deleteJobWithUndo({ id, name }, () => queryClient.invalidateQueries({ queryKey: camKeys.jobs }));
  const carving = async () => {
    try {
      const job = await createCarvingJob();
      queryClient.setQueryData(camKeys.job(job.id), job);
      void queryClient.invalidateQueries({ queryKey: camKeys.jobs });
      await navigate({ to: '/cam/$jobId/carve', params: { jobId: job.id } });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    }
  };
  const design = async () => {
    try {
      const job = await createDesignJob();
      queryClient.setQueryData(camKeys.job(job.id), job);
      void queryClient.invalidateQueries({ queryKey: camKeys.jobs });
      await navigate({ to: '/cam/$jobId/design', params: { jobId: job.id } });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <CamPage className="h-app">
      <PageHeader title="Projects" />
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-5 overflow-y-auto px-6 py-7">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <button
            type="button"
            onClick={() => void design()}
            className="group flex items-center gap-3.5 rounded-[18px] border border-outline-variant/50 bg-surface-container-low p-4 text-left shadow-elevation-1 transition-[background-color,box-shadow] duration-200 hover:bg-surface-container hover:shadow-elevation-2">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-[12px] bg-primary-container text-on-primary-container">
              <PencilRuler className="size-5" aria-hidden />
            </span>
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="text-[0.9375rem] font-medium text-on-surface">New design</span>
              <span className="text-xs text-on-surface-variant">Sketch &amp; extrude flat parts</span>
            </span>
          </button>
          <button
            type="button"
            onClick={() => void carving()}
            className="group flex items-center gap-3.5 rounded-[18px] border border-outline-variant/50 bg-surface-container-low p-4 text-left shadow-elevation-1 transition-[background-color,box-shadow] duration-200 hover:bg-surface-container hover:shadow-elevation-2">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-[12px] bg-tertiary-container text-on-tertiary-container">
              <Type className="size-5" aria-hidden />
            </span>
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="text-[0.9375rem] font-medium text-on-surface">New carving</span>
              <span className="text-xs text-on-surface-variant">Lettering or SVG V-carve</span>
            </span>
          </button>
          <button
            type="button"
            onClick={open}
            className="group flex items-center gap-3.5 rounded-[18px] border border-outline-variant/50 bg-surface-container-low p-4 text-left shadow-elevation-1 transition-[background-color,box-shadow] duration-200 hover:bg-surface-container hover:shadow-elevation-2">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-[12px] bg-primary text-on-primary">
              <FileUp className="size-5" aria-hidden />
            </span>
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="text-[0.9375rem] font-medium text-on-surface">Open model…</span>
              <span className="text-xs text-on-surface-variant">STEP, STL, or .json design</span>
            </span>
          </button>
        </div>

        {notice && (
          <p role="alert" className="rounded-lg border p-3 text-sm">
            This rehearsal has expired or is unavailable. Your saved projects are unchanged. Open a plan to start a new rehearsal.
          </p>
        )}

        {!!jobs?.length && (
          <section className="flex flex-col gap-2.5">
            <h2 className="px-1 text-xs font-medium uppercase tracking-wider text-on-surface-variant">Recent projects</h2>
            <ul className="divide-y divide-outline-variant/50 rounded-[16px] border border-outline-variant/50 bg-surface-container-low shadow-elevation-1">
              {jobs.map(job => {
                const parts = job.parts.reduce((n, p) => n + (p.milled ? p.quantity : 0), 0);
                return (
                  <li key={job.id} className="flex items-center gap-2 px-4 py-3.5 transition-colors hover:bg-surface-container">
                    <Link to={firstStage(job)} params={{ jobId: job.id }} className="flex min-w-0 grow flex-col hover:underline">
                      <span className="flex min-w-0 items-center gap-2">
                        <span className="truncate font-medium text-on-surface">{job.name}</span>
                        {job.readError && (
                          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-error-container px-2.5 py-0.5 text-xs font-medium text-on-error-container">
                            <TriangleAlert className="size-3" /> Could not be read
                          </span>
                        )}
                      </span>
                      <span className="truncate text-xs text-on-surface-variant">
                        {job.origin?.kind === 'sample' && 'Sample project · '}
                        {job.origin?.kind === 'designFile' && 'Imported design · '}
                        {job.origin?.kind === 'agent' && 'Created from Chat · '}
                        {job.carving ? 'Carving' : job.design ? 'Native design' : job.fileName}
                        {job.parts.length > 0 && ` · ${parts} ${parts === 1 ? 'part' : 'parts'} to mill`} · {kWhen.format(job.updatedAt)}
                      </span>
                    </Link>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        variant="ghost"
                        size="icon"
                        className="min-h-8 min-w-8"
                        aria-label={`Rename ${job.name}`}
                        onClick={() => setRenaming({ id: job.id, name: job.name })}>
                        <Pencil aria-hidden />
                      </Button>
                      {job.readError ? (
                        <Button
                          variant="outline"
                          size="sm"
                          className="min-h-8"
                          aria-label={`Delete ${job.name}`}
                          onClick={() => remove(job.id, job.name)}>
                          <Trash2 aria-hidden /> Delete
                        </Button>
                      ) : (
                        <Button
                          variant="ghost"
                          size="icon"
                          className="min-h-8 min-w-8"
                          aria-label={`Delete ${job.name}`}
                          onClick={() => remove(job.id, job.name)}>
                          <Trash2 aria-hidden />
                        </Button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        <AgentInbox />
        <SampleProjectCard autoOpen={!!sample} />

        <p className="rounded-[16px] border border-tertiary/20 bg-tertiary-container/45 px-4 py-3.5 text-sm leading-relaxed text-on-surface">
          <span className="mr-2 rounded-full bg-tertiary-container px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-on-tertiary-container">
            Beta
          </span>
          Making G-code here is new: check every program in the top view and the simulation before you cut, and keep a hand near the stop
          button on the first run.
        </p>
      </div>
      <RenameProjectDialog project={renaming} onOpenChange={open => !open && setRenaming(null)} onRename={rename} />
    </CamPage>
  );
}
