import { isManufacturingLocked, useCamMachine } from '@/cam/machine/camMachine';
import { saveMachinePlacement } from '@/cam/machine/saveMachinePlacement';
import { getCncApi } from '@/lib/fluidnc/machine';
import { useStore } from '@/store/store';
import { signal } from '@preact/signals-react';
import { toast } from '@wbcnc/ui/components/sonner';
import { Vector3 } from 'three';
import { errorText } from './jobsSafetyResume';

/** Shows where the program would run from the zero on the controller, while the user looks at running from there. */
export const machineZeroPreview = signal(false);
/** Shows the way the bit would go, in machine coordinates, while the user points at a move. */
export const moveTargetPreview = signal<{ x: number; y: number } | null>(null);

/** Set the machine's work XY zero to where the toolpath is placed on the camera view. */
export function setXYZeroFromToolpath(move = false) {
  if (isManufacturingLocked()) return Promise.resolve();
  const api = getCncApi();
  const { x, y } = useStore.getState().toolpathOffset;
  const promise = move ? api.setWorkspaceXYZeroAndMove(x, y) : api.setWorkspaceXYZero(x, y);
  toast.promise(promise, {
    loading: 'Setting XY zero…',
    success: `XY zero set to ${x.toFixed(2)}, ${y.toFixed(2)}`,
    error: err => `Setting XY zero failed: ${errorText(err)}`,
  });
  return promise.catch(() => {});
}

export function assertEffectiveXYZero(
  workspace: { x: number; y: number } | null | undefined,
  effective: { x: number; y: number } | null | undefined
) {
  if (workspace && effective && (Math.abs(workspace.x - effective.x) > 0.01 || Math.abs(workspace.y - effective.y) > 0.01))
    throw new Error('The effective XY offset differs from the workspace zero. Review or clear G92 offsets before starting.');
}

/** The effective work offset once its XY reports `target`, or null when the controller never reports it. */
export async function reportedXYZero(api: ReturnType<typeof getCncApi>, target: { x: number; y: number }, assertCurrent: () => void) {
  const deadline = Date.now() + 5000;
  for (;;) {
    assertCurrent();
    const wco = api.status.value?.wco;
    if (wco && Math.abs(target.x - wco.x) <= 0.01 && Math.abs(target.y - wco.y) <= 0.01) return structuredClone(wco);
    if (Date.now() >= deadline) return null;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

/** Table replies may precede the effective-offset status report after G10. */
export async function confirmedXYZero(api: ReturnType<typeof getCncApi>, assertCurrent: () => void) {
  const zero = await api.getCurrentZero();
  const wco = await reportedXYZero(api, zero, assertCurrent);
  if (!wco) {
    assertEffectiveXYZero(zero, api.status.value?.wco);
    throw new Error('Wait for a machine position report before using its zero.');
  }
  return { zero, wco };
}

/** Save the physical placement before preparation can lock the editor's deferred drag save. */
export async function moveToolpathToMachineZero() {
  if (isManufacturingLocked()) return false;
  const api = getCncApi();
  const host = api.host.value;
  const machine = useCamMachine.getState();
  const stillCurrent = () =>
    !isManufacturingLocked() &&
    api === getCncApi() &&
    api.host.value === host &&
    useCamMachine.getState().jobId === machine.jobId &&
    useCamMachine.getState().active === machine.active;
  let zero: Awaited<ReturnType<typeof api.getCurrentZero>>;
  try {
    ({ zero } = await confirmedXYZero(api, () => {
      if (!stillCurrent()) throw new Error('The machine or setup changed before its zero was confirmed.');
    }));
    await saveMachinePlacement(zero.x, zero.y, stillCurrent);
  } catch (error) {
    toast.error('Unable to move the job to the machine zero', { description: errorText(error) });
    return false;
  }
  if (!stillCurrent()) return false;
  const store = useStore.getState();
  store.setIsToolpathDragging(true);
  store.setToolpathOffset(new Vector3(zero.x, zero.y, zero.z));
  setTimeout(() => useStore.getState().setIsToolpathDragging(false));
  toast.success('Toolpath moved to the machine zero', { description: `${zero.x.toFixed(2)}, ${zero.y.toFixed(2)}` });
  return true;
}

/** Zero XY at the bit, and the toolpath follows: what's drawn stays where it will cut. */
export async function zeroXYAtBit() {
  if (isManufacturingLocked()) return;
  try {
    await getCncApi().zeroAxes(['x', 'y']);
  } catch (err) {
    toast.error('Zeroing failed', { description: errorText(err) });
    return;
  }
  await moveToolpathToMachineZero();
}
