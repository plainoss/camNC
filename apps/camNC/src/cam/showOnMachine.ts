import { useStore } from '@/store/store';
import { useDepthView } from '@/visualize/depthViewStore';
import type { PlanResult } from './camTypes';
import { isManufacturingLocked } from './machine/camMachine';

let loaded: { toolKey: string; gcode: string; diameter: number | undefined } | null = null;

/**
 * Hand a generated program to the top view, simulation and job checklist with its setup, instead of letting them
 * guess: stock height = the board's stock top (Z0 is the bottom of the board), the bit's diameter, a flat end mill (a
 * V-bit when the program's tool table says so).
 * The simulation uses one bit; with several, it shows the first.
 */
export function loadIntoMachineView(
  plan: Pick<PlanResult, 'gcode' | 'size' | 'bits'> & {
    toolKey?: string;
    programs?: Pick<PlanResult['programs'][number], 'tool' | 'diameter' | 'shape' | 'toolKey'>[];
  },
  name: string
) {
  if (isManufacturingLocked()) return;
  const store = useStore.getState();
  store.updateToolpath(plan.gcode, name);
  store.setStockHeight(plan.size[2]);
  if (plan.bits[0]) store.setToolDiameter(plan.bits[0]);
  const key = plan.toolKey ?? plan.programs?.[0]?.toolKey;
  loaded = key ? { toolKey: key, gcode: plan.gcode, diameter: plan.bits[0] ?? useStore.getState().toolDiameter } : null;
  const depth = useDepthView.getState();
  depth.setZeroAt('bottom');
  // A V-bit's or roundover bit's program names its shape in the tool table: the simulation reads the shape from there.
  depth.setToolShape(/TAPER=|ROUNDOVER R=/.test(plan.gcode) ? 'auto' : 'flat');
}

/** The physical tool identity key of the program currently in the machine view, or `null` if unknown / cleared / mismatched. */
export function loadedToolKey(): string | null {
  if (!loaded) return null;
  const s = useStore.getState();
  if (s.toolpath !== undefined && (s.toolpath === null || s.toolpath?.gcode !== loaded.gcode || s.toolDiameter !== loaded.diameter)) {
    loaded = null;
    return null;
  }
  return loaded.toolKey;
}

/** Nothing to show or run: what's loaded is not what the current step is about. */
export function clearMachineView() {
  if (isManufacturingLocked()) return;
  loaded = null;
  useStore.setState(state => {
    state.toolpath = null;
    state.toolpathName = null;
    state.stockHeightCheck = null;
  });
}
