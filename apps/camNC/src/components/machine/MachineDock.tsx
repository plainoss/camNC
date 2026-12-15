import { useStore } from '@/store/store';
import { MachinePanelContent } from './MachinePanelContent';

/**
 * The machine panel docked next to the camera view (a bottom sheet on phones), so the view stays usable. Dark like the
 * camera view's header and overlays, which carry their own `dark` class.
 */
export function MachineDock() {
  const open = useStore(s => s.machinePanelOpen);
  const setOpen = useStore(s => s.setMachinePanelOpen);
  if (!open) return null;
  return (
    <aside
      className="dark scheme-dark bg-surface-container-low text-on-surface shrink-0 w-[22rem] h-dvh border-l border-outline-variant/60 max-sm:fixed max-sm:inset-x-0 max-sm:bottom-14 max-sm:top-auto max-sm:h-[60dvh] max-sm:w-full max-sm:border-l-0 max-sm:border-t max-sm:z-30 max-sm:rounded-t-[24px] max-sm:shadow-elevation-3"
      aria-label="Machine panel">
      <MachinePanelContent onClose={() => setOpen(false)} />
    </aside>
  );
}
