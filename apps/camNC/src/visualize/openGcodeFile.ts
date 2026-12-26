import { isManufacturingLocked } from '@/cam/machine/camMachine';
import { useStore } from '@/store/store';
import { toast } from '@wbcnc/ui/components/sonner';
import { auditGcodeSafety } from './toolpathAudit';

/** Let the user pick a G-code file and load it as the toolpath. */
export function openGcodeFile() {
  if (isManufacturingLocked()) return;
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.gcode, .nc';
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file) return;
    const gcode = await file.text();
    if (isManufacturingLocked()) return;
    const store = useStore.getState();
    store.updateToolpath(gcode, file.name);
    const warnings = auditGcodeSafety({ gcode, stockHeight: store.stockHeight ?? 0, checkMotionSafety: true });
    const errors = warnings.filter(w => w.severity === 'error');
    const warns = warnings.filter(w => w.severity === 'warn');
    if (errors.length > 0) {
      toast.error(`Loaded ${file.name} with safety errors: ${errors[0]!.message}`);
    } else if (warns.length > 0) {
      if (typeof toast.warning === 'function') toast.warning(warns[0]!.message);
      else toast.info(warns[0]!.message);
    }
  };
  input.click();
}
