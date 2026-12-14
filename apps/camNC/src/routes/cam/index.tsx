import { zodValidator } from '@tanstack/zod-adapter';
import { z } from 'zod';
import { AgentInbox } from '@/cam/agent/AgentInbox';
import { MachineReadinessStrip } from '@/cam/MachineReadinessStrip';
import { SampleProjectCard } from '@/cam/samples/SampleProjectCard';
import { PageHeader } from '@/components/page-header';
import { CamPage } from '@/cam/CamPage';
import { camKeys, useCamJobs } from '@/cam/camQueries';
import { createCarvingJob, createDesignJob } from '@/cam/jobDb';
import { deleteJobWithUndo, useHiddenJobIds } from '@/cam/pendingJobDeletions';
import { kDesignFile, kModelFile } from '@/cam/jobDb';
import { createJobFromFile, firstStage, pickModelFile, toastNotAModel } from '@/cam/openModelFile';
import { isManufacturingLocked, useCamMachine } from '@/cam/machine/camMachine';
import { selectMachineBounds, useStore } from '@/store/store';
import { kGcodeFile, pickFile, useOpenFile } from '@/visualize/useOpenFile';
import { wrongFileMessage } from '@/visualize/dropMessages';
import { useQueryClient } from '@tanstack/react-query';
import { createFileRoute, Link, useNavigate, useSearch } from '@tanstack/react-router';
import { Button } from '@wbcnc/ui/components/button';
import { toast } from '@wbcnc/ui/components/sonner';
import { Box, FileCode2, FileUp, PencilRuler, Trash2, TriangleAlert, Type } from 'lucide-react';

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
  const openGcode = useOpenFile();
  const hasBounds = useStore(s => !!selectMachineBounds(s));

  const openDirectGcode = async () => {
    if (isManufacturingLocked()) {
      toast.info('Review or dismiss the original machine job before loading another file.');
      return;
    }
    const file = await pickFile('.gcode,.nc,.ngc,.tap,.txt');
    if (!file) return;
    if (!kGcodeFile.test(file.name)) {
      toast.error(wrongFileMessage('/cam'));
      return;
    }
    if (useCamMachine.getState().jobId) useCamMachine.getState().leave();
    const loaded = await openGcode(file);
    if (!loaded) return;
    await navigate({ to: hasBounds ? '/visualize/2DView' : '/start' });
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
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-5 overflow-y-auto p-6">
        <MachineReadinessStrip />

        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          <button
            onClick={() => void design()}
            className="flex flex-col items-start gap-2 rounded-xl border p-5 text-left hover:bg-muted/50">
            <PencilRuler className="size-7 shrink-0 text-primary" />
            <span className="text-base font-medium">New design</span>
            <span className="text-xs leading-relaxed text-muted-foreground">
              Sketch and dimension a flat part, then prepare its cuts and machining here.
            </span>
            <span className="mt-auto inline-flex items-center gap-1 rounded-md border px-2.5 py-1 max-sm:min-h-10 max-sm:px-3.5 text-xs font-medium text-foreground">
              Start design →
            </span>
          </button>
          <button
            onClick={() => void carving()}
            className="flex flex-col items-start gap-2 rounded-xl border p-5 text-left hover:bg-muted/50">
            <Type className="size-7 shrink-0 text-primary" />
            <span className="text-base font-medium">New carving</span>
            <span className="text-xs leading-relaxed text-muted-foreground">
              Type lettering or open an SVG, place it on a board, and V-carve it.
            </span>
            <span className="mt-auto inline-flex items-center gap-1 rounded-md border px-2.5 py-1 max-sm:min-h-10 max-sm:px-3.5 text-xs font-medium text-foreground">
              Start carving →
            </span>
          </button>
          <button
            onClick={open}
            className="flex flex-col items-start gap-2 rounded-xl border-2 border-dashed p-5 text-left hover:bg-muted/50">
            <Box className="size-7 shrink-0 text-muted-foreground" />
            <span className="text-base font-medium">Import STEP / STL</span>
            <span className="text-xs leading-relaxed text-muted-foreground">
              Drop a 3D model or saved design. Parts are laid flat automatically.
            </span>
            <span className="mt-auto inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 max-sm:min-h-10 max-sm:px-3.5 text-xs font-medium text-primary-foreground">
              <FileUp className="size-3.5" /> Open model…
            </span>
          </button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>Already have a G-code file (.nc, .gcode)?</span>
          <Button type="button" variant="outline" size="sm" className="h-7 max-sm:h-10 text-xs" onClick={() => void openDirectGcode()}>
            <FileCode2 className="size-3.5" /> Open G-code…
          </Button>
        </div>

        {notice && (
          <p role="alert" className="rounded-lg border p-3 text-sm">
            This rehearsal has expired or is unavailable. Your saved projects are unchanged. Open a plan to start a new rehearsal.
          </p>
        )}
        <SampleProjectCard autoOpen={!!sample} />
        <AgentInbox />

        {!!jobs?.length && (
          <section className="flex flex-col gap-2">
            <h2 className="text-sm font-medium text-muted-foreground">Recent projects</h2>
            <ul className="divide-y rounded-lg border">
              {jobs.map(job => {
                const parts = job.parts.reduce((n, p) => n + (p.milled ? p.quantity : 0), 0);
                return (
                  <li key={job.id} className="flex items-center gap-3 px-4 py-3">
                    <Link to={firstStage(job)} params={{ jobId: job.id }} className="flex min-w-0 grow flex-col hover:underline">
                      <span className="flex min-w-0 items-center gap-2">
                        <span className="truncate font-medium">{job.name}</span>
                        {job.readError && (
                          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-destructive/10 px-2 py-px text-xs text-destructive">
                            <TriangleAlert className="size-3" /> Could not be read
                          </span>
                        )}
                      </span>
                      <span className="truncate text-xs text-muted-foreground">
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

        <p className="rounded-lg bg-violet-500/10 px-4 py-3 text-sm leading-relaxed">
          <span className="mr-2 rounded-full bg-violet-500/15 px-1.5 py-px text-[10px] font-medium uppercase tracking-wide text-violet-700 dark:text-violet-300">
            Beta
          </span>
          Making G-code here is new: check every program in the top view and the simulation before you cut, and keep a hand near the stop
          button on the first run.
        </p>
      </div>
    </CamPage>
  );
}
