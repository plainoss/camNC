import { getCncApi } from '@/lib/fluidnc/machine';
import { isJobOfToolpath } from '@/lib/machine/jobs';
import { useStore } from '@/store/store';
import { ParsedToolpath } from './gcodeParsing';
import { ProgressSplit, resolveJobProgressSplit } from './jobProgress';

/**
 * Where the running camNC job is on `toolpath`, snapped to the tool's reported position, or null when no job of
 * this toolpath runs. Positions are in toolpath (work) coordinates.
 */
export function useJobProgressSplit(toolpath: ParsedToolpath | null): ProgressSplit | null {
  'use no memo';
  const api = getCncApi();
  const job = api.jobProgress.value;
  const mpos = api.machinePos.value;
  const wcoZ = api.status.value?.wco.z ?? 0;
  const offset = useStore(s => s.toolpathOffset);
  // Only the file camNC uploaded for it corresponds to the loaded toolpath.
  if (!toolpath || !job || !isJobOfToolpath(job.file, toolpath.gcode)) return null;
  return resolveJobProgressSplit(toolpath, job.file, job.percent, mpos, wcoZ, offset);
}
