import { camKeys } from '@/cam/camQueries';
import { createCarvingJob, createDesignJob } from '@/cam/jobDb';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { toast } from '@wbcnc/ui/components/sonner';
import { useCallback, useRef, useState } from 'react';

export type NewCamJobKind = 'design' | 'carving';

/** Creates a blank Part Studio design or V-carving project and opens it in its editor. */
export function useNewCamJob() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [pending, setPending] = useState<NewCamJobKind | null>(null);
  const creatingRef = useRef(false);

  const start = useCallback(
    async (kind: NewCamJobKind) => {
      if (creatingRef.current) return;
      creatingRef.current = true;
      setPending(kind);
      try {
        const job = kind === 'design' ? await createDesignJob() : await createCarvingJob();
        queryClient.setQueryData(camKeys.job(job.id), job);
        void queryClient.invalidateQueries({ queryKey: camKeys.jobs });
        await navigate({
          to: kind === 'design' ? '/cam/$jobId/design' : '/cam/$jobId/carve',
          params: { jobId: job.id },
        });
      } catch (e) {
        toast.error(e instanceof Error ? e.message : String(e));
      } finally {
        creatingRef.current = false;
        setPending(null);
      }
    },
    [navigate, queryClient]
  );

  const openDesign = useCallback(() => start('design'), [start]);
  const openCarving = useCallback(() => start('carving'), [start]);

  return { pending, openDesign, openCarving };
}
