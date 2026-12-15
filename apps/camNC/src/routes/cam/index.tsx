import { zodValidator } from '@tanstack/zod-adapter';
import { z } from 'zod';
import { AgentInbox } from '@/cam/agent/AgentInbox';
import { SampleProjectCard } from '@/cam/samples/SampleProjectCard';
import { PageHeader } from '@/components/page-header';
import { CamPage } from '@/cam/CamPage';
import { camKeys, useCamJobs } from '@/cam/camQueries';
import { createCarvingJob, createDesignJob } from '@/cam/jobDb';
import { deleteJobWithUndo, useHiddenJobIds } from '@/cam/pendingJobDeletions';
import { kDesignFile, kModelFile } from '@/cam/jobDb';
import { createJobFromFile, firstStage, pickModelFile, toastNotAModel } from '@/cam/openModelFile';
import { useQueryClient } from '@tanstack/react-query';
import { createFileRoute, Link, useNavigate, useSearch } from '@tanstack/react-router';
import { Button } from '@wbcnc/ui/components/button';
import { toast } from '@wbcnc/ui/components/sonner';
import { Box, FileUp, PencilRuler, Trash2, TriangleAlert, Type } from 'lucide-react';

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
        <button
          onClick={() => void design()}
          className="group flex items-center gap-4 rounded-[20px] border border-outline-variant/50 bg-surface-container-low p-5 text-left shadow-elevation-1 transition-[background-color,box-shadow] duration-200 hover:bg-surface-container hover:shadow-elevation-2">
          <span className="flex size-12 shrink-0 items-center justify-center rounded-[16px] bg-primary-container text-on-primary-container">
            <PencilRuler className="size-6" />
          </span>
          <span className="flex flex-col gap-1">
            <span className="text-[1.0625rem] font-medium text-on-surface">New design</span>
            <span className="text-sm text-on-surface-variant">
              Sketch and dimension a flat part, then prepare its cuts and machining here.
            </span>
          </span>
        </button>
        <button
          onClick={() => void carving()}
          className="group flex items-center gap-4 rounded-[20px] border border-outline-variant/50 bg-surface-container-low p-5 text-left shadow-elevation-1 transition-[background-color,box-shadow] duration-200 hover:bg-surface-container hover:shadow-elevation-2">
          <span className="flex size-12 shrink-0 items-center justify-center rounded-[16px] bg-tertiary-container text-on-tertiary-container">
            <Type className="size-6" />
          </span>
          <span className="flex flex-col gap-1">
            <span className="text-[1.0625rem] font-medium text-on-surface">New carving</span>
            <span className="text-sm text-on-surface-variant">Type lettering or open an SVG, place it on a board, and V-carve it.</span>
          </span>
        </button>
        <button
          onClick={open}
          className="flex flex-col items-center gap-3 rounded-[24px] border-2 border-dashed border-outline-variant bg-surface-container-lowest/75 p-9 text-center transition-[background-color,border-color] duration-200 hover:border-primary/50 hover:bg-surface-container-low">
          <span className="flex size-14 items-center justify-center rounded-[20px] bg-secondary-container text-on-secondary-container">
            <Box className="size-7" />
          </span>
          <span className="text-[1.125rem] font-medium text-on-surface">Drop a STEP or STL file of your project</span>
          <span className="max-w-md text-sm leading-relaxed text-on-surface-variant">
            Boards and panels are found and laid flat automatically. Pockets, holes and outlines become G-code for your machine. Everything
            stays in this browser.
          </span>
          <span className="mt-1 inline-flex items-center gap-2 rounded-full bg-primary px-6 py-2.5 text-sm font-medium text-on-primary shadow-elevation-1">
            <FileUp className="size-4" /> Open model…
          </span>
        </button>

        {notice && (
          <p role="alert" className="rounded-lg border p-3 text-sm">
            This rehearsal has expired or is unavailable. Your saved projects are unchanged. Open a plan to start a new rehearsal.
          </p>
        )}
        <SampleProjectCard autoOpen={!!sample} />
        <AgentInbox />

        {!!jobs?.length && (
          <section className="flex flex-col gap-2.5">
            <h2 className="px-1 text-xs font-medium uppercase tracking-wider text-on-surface-variant">Recent projects</h2>
            <ul className="divide-y divide-outline-variant/50 rounded-[16px] border border-outline-variant/50 bg-surface-container-low shadow-elevation-1">
              {jobs.map(job => {
                const parts = job.parts.reduce((n, p) => n + (p.milled ? p.quantity : 0), 0);
                return (
                  <li key={job.id} className="flex items-center gap-3 px-4 py-3.5 transition-colors hover:bg-surface-container">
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
                    {job.readError ? (
                      <Button variant="outline" size="sm" aria-label={`Delete ${job.name}`} onClick={() => remove(job.id, job.name)}>
                        <Trash2 /> Delete
                      </Button>
                    ) : (
                      <Button variant="ghost" size="icon" aria-label={`Delete ${job.name}`} onClick={() => remove(job.id, job.name)}>
                        <Trash2 />
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        <p className="rounded-[16px] border border-tertiary/20 bg-tertiary-container/45 px-4 py-3.5 text-sm leading-relaxed text-on-surface">
          <span className="mr-2 rounded-full bg-tertiary-container px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-on-tertiary-container">
            Beta
          </span>
          Making G-code here is new: check every program in the top view and the simulation before you cut, and keep a hand near the stop
          button on the first run.
        </p>
      </div>
    </CamPage>
  );
}
