import { useStore } from '@/store/store';
import { cn } from '@wbcnc/ui/lib/utils';
import { useState } from 'react';
import { MachinePanelContent } from './MachinePanelContent';

/**
 * The machine panel docked next to the camera view (a two-detent bottom sheet on phones so the live bed/toolpath stays visible).
 */
export function MachineDock() {
  const open = useStore(s => s.machinePanelOpen);
  const setOpen = useStore(s => s.setMachinePanelOpen);
  const [mobileExpanded, setMobileExpanded] = useState(false);
  if (!open) return null;
  return (
    <aside
      className={cn(
        'dark bg-background text-foreground shrink-0 w-[22rem] xl:w-[24rem] h-dvh border-l max-sm:fixed max-sm:inset-x-0 max-sm:bottom-14 max-sm:top-auto max-sm:w-full max-sm:border-l-0 max-sm:border-t max-sm:z-30 max-sm:rounded-t-xl max-sm:shadow-lg transition-[height] duration-200',
        mobileExpanded ? 'max-sm:h-[76dvh]' : 'max-sm:h-[57dvh]'
      )}
      aria-label="Machine panel">
      <MachinePanelContent
        mobileExpanded={mobileExpanded}
        onToggleMobileExpand={() => setMobileExpanded(v => !v)}
        onClose={() => setOpen(false)}
      />
    </aside>
  );
}
