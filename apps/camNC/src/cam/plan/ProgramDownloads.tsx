import { formatDuration } from '@/visualize/stockSim/jobTimeline';
import { DropdownMenuItem } from '@wbcnc/ui/components/dropdown-menu';
import { Download } from 'lucide-react';
import type { PlanResult } from '../camTypes';

export function ProgramDownloads({
  programs,
  disabled,
  onDownload,
}: {
  programs: PlanResult['programs'];
  disabled: boolean;
  onDownload: (program: PlanResult['programs'][number], kind: 'gcode' | 'setup') => void;
}) {
  const suffix = (program: PlanResult['programs'][number], index: number) => {
    if (programs.length <= 1) return '';
    const repeated = programs.filter(item => item.tool === program.tool).length > 1;
    const duration = Number.isFinite(program.timeMin) && program.timeMin > 0 ? ` · ${formatDuration(program.timeMin * 60)}` : '';
    return ` · ${repeated ? `P${index + 1} ` : ''}T${program.tool} ⌀${program.diameter}${duration}`;
  };
  return (
    <>
      {programs.map((program, index) => (
        <DropdownMenuItem key={`gcode-${index}`} disabled={disabled} onSelect={() => onDownload(program, 'gcode')}>
          <Download /> Download G-code{suffix(program, index)}
        </DropdownMenuItem>
      ))}
      {programs.map(
        (program, index) =>
          program.setupSheet && (
            <DropdownMenuItem key={`setup-${index}`} disabled={disabled} onSelect={() => onDownload(program, 'setup')}>
              <Download /> Download setup sheet{suffix(program, index)}
            </DropdownMenuItem>
          )
      )}
    </>
  );
}
