import { isManufacturingLocked } from '@/cam/machine/camMachine';
import { isDemoMode } from '@/lib/demo/demo-mode';
import { useStore } from '@/store/store';
import { toast } from '@wbcnc/ui/components/sonner';

/** Let the user pick a G-code file and load it as the toolpath. */
export function openGcodeFile() {
  if (isManufacturingLocked()) return;
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.gcode, .nc';
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file) return;
    try {
      const gcode = await file.text();
      if (isManufacturingLocked()) return;
      useStore.getState().updateToolpath(gcode, file.name);
      toast.success(isDemoMode() ? `Loaded ${file.name}. It stays in your browser.` : `Loaded ${file.name}`);
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause);
      toast.error(`Could not load ${file.name}: ${reason}`);
    }
  };
  input.click();
}
