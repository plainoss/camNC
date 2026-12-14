import { camKeys } from '@/cam/camQueries';
import { kDesignFile, kModelFile } from '@/cam/jobDb';
import { isManufacturingLocked } from '@/cam/machine/camMachine';
import { createJobFromFile, firstStage } from '@/cam/openModelFile';
import { isDemoMode } from '@/lib/demo/demo-mode';
import { useStore } from '@/store/store';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { toast } from '@wbcnc/ui/components/sonner';
import { useCallback } from 'react';
import { wrongFileMessage } from './dropMessages';

export const kGcodeFile = /\.(gcode|nc|ngc|tap|txt)$/i;

/** Let the user pick a file `useOpenFile` can open; resolves to null if nothing was picked. */
export function pickFile(accept = '.gcode,.nc,.ngc,.tap,.txt,.step,.stp,.stl,.json'): Promise<File | null> {
  return new Promise(resolve => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.onchange = () => resolve(input.files?.[0] ?? null);
    input.oncancel = () => resolve(null);
    input.click();
  });
}

/** Opens a file by its type: G-code becomes the toolpath, entirely in the browser, and a model or design starts a new CAM job. */
export function useOpenFile() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  return useCallback(
    async (file: File): Promise<boolean> => {
      if (isManufacturingLocked()) {
        toast.info('Review or dismiss the original machine job before loading another file.');
        return false;
      }
      if (kModelFile.test(file.name) || kDesignFile.test(file.name)) {
        let job;
        try {
          job = await createJobFromFile(file);
        } catch (cause) {
          toast.error(cause instanceof Error ? cause.message : String(cause));
          return false;
        }
        void queryClient.invalidateQueries({ queryKey: camKeys.jobs });
        void navigate({ to: firstStage(job), params: { jobId: job.id } });
        return true;
      }
      if (!kGcodeFile.test(file.name)) {
        toast.error(wrongFileMessage(window.location.pathname));
        return false;
      }
      const gcode = await file.text();
      if (isManufacturingLocked()) return false;
      useStore.getState().updateToolpath(gcode, file.name);
      toast.success(isDemoMode() ? `Loaded ${file.name}. It stays in your browser.` : `Loaded ${file.name}`);
      return true;
    },
    [navigate, queryClient]
  );
}
