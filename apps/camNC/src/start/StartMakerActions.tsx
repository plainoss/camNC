import { useCamJobs } from '@/cam/camQueries';
import { useHiddenJobIds } from '@/cam/pendingJobDeletions';
import { useNewCamJob } from '@/cam/useNewCamJob';
import { Link } from '@tanstack/react-router';
import { Button } from '@wbcnc/ui/components/button';
import { FileUp, FolderOpen, PencilRuler, Type } from 'lucide-react';
import { useId } from 'react';

export interface StartMakerActionsProps {
  onChooseFile: () => void;
  onOpenSample: () => void;
  samplePending: boolean;
  sampleError: string | null;
  canOpenWorkspace: boolean;
  onOpenWorkspace: () => void;
}

/** First-open maker workflow launcher rendered inside the `/start` DarkScope card. */
export function StartMakerActions({
  onChooseFile,
  onOpenSample,
  samplePending,
  sampleError,
  canOpenWorkspace,
  onOpenWorkspace,
}: StartMakerActionsProps) {
  const { pending, openDesign, openCarving } = useNewCamJob();
  const hidden = useHiddenJobIds();
  const jobs = useCamJobs().data?.filter(job => !hidden.has(job.id)) ?? [];
  const designHintId = useId();
  const carvingHintId = useId();

  return (
    <>
      <div className="space-y-1">
        <h1 className="text-base font-medium text-on-surface">Start a project</h1>
        <p className="text-xs leading-relaxed text-muted-foreground sm:text-sm">
          Open G-code or a 3D model, design a flat part, or carve lettering.
        </p>
      </div>

      <Button className="w-full" onClick={onChooseFile}>
        <FileUp aria-hidden /> Choose file
      </Button>

      <div className="grid w-full grid-cols-2 gap-2">
        <button
          type="button"
          aria-label="New design"
          aria-describedby={designHintId}
          disabled={pending !== null}
          onClick={() => void openDesign()}
          className="flex flex-col items-start gap-1.5 rounded-2xl border border-outline-variant/60 bg-surface-container-low/90 px-3 py-2.5 text-left transition-[background-color,border-color,transform] duration-200 ease-[cubic-bezier(0.2,0,0,1)] hover:border-primary/50 hover:bg-surface-container active:scale-[0.98] disabled:pointer-events-none disabled:opacity-38 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary">
          <span className="flex items-center gap-2">
            <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-primary-container text-on-primary-container">
              <PencilRuler className="size-4" aria-hidden />
            </span>
            <span className="text-sm font-medium text-on-surface">New design</span>
          </span>
          <span id={designHintId} className="text-xs leading-snug text-on-surface-variant">
            {pending === 'design' ? 'Opening…' : 'Sketch a flat part'}
          </span>
        </button>

        <button
          type="button"
          aria-label="New carving"
          aria-describedby={carvingHintId}
          disabled={pending !== null}
          onClick={() => void openCarving()}
          className="flex flex-col items-start gap-1.5 rounded-2xl border border-outline-variant/60 bg-surface-container-low/90 px-3 py-2.5 text-left transition-[background-color,border-color,transform] duration-200 ease-[cubic-bezier(0.2,0,0,1)] hover:border-tertiary/50 hover:bg-surface-container active:scale-[0.98] disabled:pointer-events-none disabled:opacity-38 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary">
          <span className="flex items-center gap-2">
            <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-tertiary-container text-on-tertiary-container">
              <Type className="size-4" aria-hidden />
            </span>
            <span className="text-sm font-medium text-on-surface">New carving</span>
          </span>
          <span id={carvingHintId} className="text-xs leading-snug text-on-surface-variant">
            {pending === 'carving' ? 'Opening…' : 'Text or SVG on a board'}
          </span>
        </button>
      </div>

      <div className="flex w-full flex-wrap items-center justify-center gap-2">
        <Button variant="secondary" size="sm" disabled={samplePending} onClick={onOpenSample}>
          {samplePending ? 'Opening sample…' : 'Use a sample'}
        </Button>
        {canOpenWorkspace && (
          <Button variant="outline" size="sm" onClick={onOpenWorkspace}>
            Open workspace
          </Button>
        )}
      </div>

      <Link
        to="/cam"
        className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium text-primary hover:bg-surface-container-highest/60 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary">
        <FolderOpen className="size-3.5" aria-hidden />
        {jobs.length > 0 ? `My projects (${jobs.length})` : 'CAM projects'}
      </Link>

      {sampleError && (
        <p role="alert" className="text-sm text-destructive">
          {sampleError}
        </p>
      )}
    </>
  );
}
