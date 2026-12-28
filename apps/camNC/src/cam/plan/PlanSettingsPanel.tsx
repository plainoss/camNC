import { Label } from '@wbcnc/ui/components/label';

import { entryOf, finishLapOn, jobCutting, type MaterialKey, type PlanSettingsV1 } from '../planSettings';
import { BitSettings } from './BitPicker';
import { CuttingDataEditor } from './CuttingDataEditor';
import { NumberInput } from '../NumberInput';

/**
 * Bits, their cutting data in the board's material, cut-through depth: everything the Plan step needs from the user,
 * with practical woodworking defaults. The Plan step's Settings tab.
 */
export function PlanSettingsPanel({
  value,
  material,
  onChange,
}: {
  value: PlanSettingsV1;
  /** The shown board's material: cutting data is per bit + material. */
  material: MaterialKey;
  onChange: (v: PlanSettingsV1) => void;
}) {
  const set = (patch: Partial<PlanSettingsV1>) => onChange({ ...value, ...patch });
  const activeEntry = entryOf(value) === 'ramp' ? 'ramp entry' : 'plunge entry';
  const activeFinishLap = finishLapOn(value) ? 'finish lap on' : 'no finish lap (one lap per stepdown, straight to size)';

  return (
    <div className="flex flex-col gap-4">
      <BitSettings value={value} onChange={onChange} />

      <section className="flex flex-col gap-1.5" aria-label="Cutting data">
        <h3 className="text-sm font-medium">
          Cutting data · ⌀{value.bit.diameter} in {material}
        </h3>
        <CuttingDataEditor bit={value.bit} material={material} job={jobCutting(value)} onJobChange={cutting => set({ cutting })} />
        {value.smallBit && value.smallBit.diameter < value.bit.diameter && (
          <>
            <h3 className="pt-2 text-sm font-medium">
              Second bit · ⌀{value.smallBit.diameter} in {material}
            </h3>
            <CuttingDataEditor bit={value.smallBit} material={material} />
          </>
        )}
      </section>

      <section className="flex flex-col gap-1.5">
        <Label htmlFor="plan-cut-below">Cut through to (mm below the board)</Label>
        <NumberInput
          id="plan-cut-below"
          min={0}
          max={2}
          unit="mm"
          commit="change"
          value={value.cutBelow}
          onCommit={cutBelow => set({ cutBelow })}
          aria-describedby="plan-cut-below-help"
        />
        <p id="plan-cut-below-help" className="text-xs text-muted-foreground">
          0–2 mm. The final pass ends at Z−{value.cutBelow}, in the spoilboard.
        </p>
      </section>

      <p className="rounded-lg bg-muted/50 p-3 text-xs leading-relaxed text-muted-foreground">
        Job settings: Z0 at the bottom of the board, {activeEntry}, {activeFinishLap}, climb cut. Switch the finish lap and the way in on an
        outline’s or pocket’s wall section, on the Operations tab.
      </p>
    </div>
  );
}
