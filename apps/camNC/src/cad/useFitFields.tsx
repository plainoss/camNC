import type { CadPartCut, CadValueScope } from '@wbcnc/cad';
import { useMemo, useState, type ReactNode } from 'react';
import { DialogValueField } from './DialogValueField';
import { useDesignUnits } from './designUnits';
import { useReliefBit } from './reliefBit';

/** Variables a design keeps its fit in; a new step's fit or clearance follows the first of them it has. */
const kFitVariables = ['fit', 'tolerance', 'tollerance', 'clearance'];

export interface FitValue {
  clearance: number;
  clearanceExpression?: string;
  /** Always present: null for square corners, so turning bones off clears a saved setting. */
  cornerRelief: CadPartCut['cornerRelief'];
}

/**
 * The "Fit and CNC" fields a Joint and a Subtract share: the room left on each side (`label`), which follows the
 * design's fit variable when it has one, and bone corners for the bit the job is planned with. `onEdit` hears each
 * change, so the dialog can clear an error it showed.
 */
export function useFitFields({
  step,
  variables,
  label,
  defaultFit,
  onEdit,
}: {
  step?: CadPartCut;
  variables?: CadValueScope;
  label: string;
  /** mm a new step starts with when the design has no fit variable. */
  defaultFit: number;
  onEdit?: () => void;
}): { value: { error: string } | FitValue; fieldset: ReactNode } {
  const { parseCadValue, lengthText, lengthUnit } = useDesignUnits();
  const fit = kFitVariables.find(name => variables && Object.hasOwn(variables, name));
  const [fitText, setFitText] = useState(step ? (step.clearanceExpression ?? lengthText(step.clearance)) : (fit ?? lengthText(defaultFit)));
  const plannedBit = useReliefBit();
  const [bones, setBones] = useState(step ? step.cornerRelief !== null : true);
  const [diameterText, setDiameterText] = useState(
    step?.cornerRelief ? (step.cornerRelief.diameterExpression ?? lengthText(step.cornerRelief.diameter)) : lengthText(plannedBit)
  );
  const value = useMemo<{ error: string } | FitValue>(() => {
    const parsed = parseCadValue(fitText, { unit: 'mm', variables });
    if ('error' in parsed) return { error: parsed.error };
    if (parsed.value < 0) return { error: `A ${label.toLowerCase()} can’t be less than nothing.` };
    let cornerRelief: CadPartCut['cornerRelief'] = null;
    if (bones) {
      const diameter = parseCadValue(diameterText, { unit: 'mm', variables });
      if ('error' in diameter) return { error: diameter.error };
      if (!(diameter.value > 0)) return { error: 'Bone corners need a bit diameter greater than zero.' };
      cornerRelief = { diameter: diameter.value, ...(diameter.expression && { diameterExpression: diameter.expression }) };
    }
    return { clearance: parsed.value, clearanceExpression: parsed.expression, cornerRelief };
  }, [fitText, bones, diameterText, variables, label, parseCadValue]);
  const edited =
    <T,>(set: (value: T) => void) =>
    (next: T) => {
      set(next);
      onEdit?.();
    };
  const fieldset = (
    <fieldset>
      <legend>Fit and CNC</legend>
      <DialogValueField
        label={label}
        value={fitText}
        onChange={edited(setFitText)}
        placeholder={lengthText(defaultFit)}
        unit={lengthUnit}
      />
      <label>
        <input type="checkbox" checked={bones} onChange={event => edited(setBones)(event.target.checked)} />
        Bone corners
      </label>
      {bones && (
        <DialogValueField
          label="Bit diameter"
          value={diameterText}
          onChange={edited(setDiameterText)}
          placeholder={lengthText(plannedBit)}
          unit={lengthUnit}
        />
      )}
    </fieldset>
  );
  return { value, fieldset };
}
