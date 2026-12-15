import type { LibraryTool } from '@wbcnc/cam';
import { Button } from '@wbcnc/ui/components/button';
import { cn } from '@wbcnc/ui/lib/utils';
import { ChevronRight, RotateCcw, Save } from 'lucide-react';
import { useId, useState } from 'react';
import {
  cuttingKey,
  savedCuttingFor,
  kAdvancedCuttingFields,
  kCuttingHints,
  kMainCuttingFields,
  kCuttingLabels,
  kSourceLabels,
  without,
  resolveCutting,
  useCuttingData,
  type CuttingData,
  type CuttingField,
} from '../cuttingData';
import { Hint } from '../Hint';
import { NumberInput } from '../NumberInput';
import type { MaterialKey } from '../planSettings';

const bitName = (bit: LibraryTool) => `⌀${bit.diameter} ${bit.name}`;

/**
 * Cutting data of one bit in one material, each value with where it comes from. A value is applied as it is entered
 * (Enter or leaving the field): with `onJobChange` to this job, else saved for the bit + material (every job). Saving
 * a job's values for every job is the secondary action, per row and for all of them at the top.
 */
export function CuttingDataEditor({
  bit,
  material,
  job,
  onJobChange,
  fields,
  className,
}: {
  bit: LibraryTool;
  material: MaterialKey;
  /** This job's overrides; only the job's main bit has them. */
  job?: Partial<CuttingData>;
  onJobChange?: (job: Partial<CuttingData>) => void;
  /** Only these values. Unset: the ones people tune, and the rest under Advanced. */
  fields?: CuttingField[];
  className?: string;
}) {
  const shown = fields ?? kMainCuttingFields;
  const advanced = fields ? [] : kAdvancedCuttingFields;
  const [open, setOpen] = useState(false);
  const key = cuttingKey(bit, material);
  const uid = useId();
  const saved = useCuttingData(s => savedCuttingFor(s.saved, bit, material));
  const { save, reset } = useCuttingData.getState();
  const { values, source } = resolveCutting(bit, material, saved, job);
  // Feeds, speeds and steps are > 0; the wall finish may be 0 (off).
  const rangeOf = (f: CuttingField) => {
    const { min, unit } = kCuttingLabels[f];
    return { min: min ?? 0, minExclusive: min === undefined, unit: unit.startsWith('×') ? undefined : unit.split(' ')[0] };
  };
  const apply = (field: CuttingField, v: number) =>
    onJobChange ? onJobChange({ ...job, [field]: v }) : save(key, { [field]: v } as Partial<CuttingData>);
  const undo = (field: CuttingField) => {
    if (source[field] === 'job' && onJobChange) {
      onJobChange(without(job ?? {}, field));
    } else reset(key, field);
  };
  /** This job's values become the saved ones for the bit + material, and the job follows them again. */
  const keep = (only?: CuttingField) => {
    if (!onJobChange || !job) return;
    const moving = Object.fromEntries(Object.entries(job).filter(([f]) => !only || f === only)) as Partial<CuttingData>;
    save(key, moving);
    onJobChange(Object.fromEntries(Object.entries(job).filter(([f]) => !(f in moving))));
  };
  const jobOnly = [...shown, ...advanced].filter(f => source[f] === 'job');
  const changedInAdvanced = advanced.filter(f => source[f] === 'job' || source[f] === 'saved').length;
  const forAll = `${bitName(bit)} + ${material}`;

  const row = (field: CuttingField) => {
    const { label, unit } = kCuttingLabels[field];
    const id = `${uid}-${field}`;
    const back = saved?.[field] !== undefined && source[field] === 'job' ? 'saved' : 'library or default';
    return (
      <div key={field} className="grid grid-cols-[1fr_96px_auto] items-center gap-x-2 text-[13px]">
        <Hint text={kCuttingHints[field]} id={`${id}-hint`} side="left">
          <div className="col-span-2 grid grid-cols-subgrid items-center">
            <label htmlFor={id} className="flex flex-col">
              <span>{label}</span>
              <span className={cn('text-[11px]', source[field] === 'job' ? 'text-amber-600 dark:text-amber-400' : 'text-muted-foreground')}>
                {unit} · {kSourceLabels[source[field]]}
              </span>
            </label>
            <div className="flex flex-col">
              <NumberInput
                id={id}
                className="h-8"
                digits={3}
                value={values[field]}
                onCommit={v => apply(field, v)}
                aria-describedby={`${id}-hint`}
                {...rangeOf(field)}
              />
            </div>
          </div>
        </Hint>
        <span className="flex">
          {source[field] === 'job' && onJobChange && (
            <Hint text={`Save ${label.toLowerCase()} for every job with ${forAll}.`}>
              <Button size="icon" variant="ghost" className="size-7" aria-label={`${label}: save as default`} onClick={() => keep(field)}>
                <Save className="size-3.5" />
              </Button>
            </Hint>
          )}
          {source[field] === 'job' || source[field] === 'saved' ? (
            <Hint text={`Forget this change and use the ${back} value again.`}>
              <Button
                size="icon"
                variant="ghost"
                className="size-7"
                aria-label={`${label}: back to the ${back} value`}
                onClick={() => undo(field)}>
                <RotateCcw className="size-3.5" />
              </Button>
            </Hint>
          ) : (
            <span className="w-7" />
          )}
        </span>
      </div>
    );
  };

  return (
    <div className={cn('flex flex-col gap-2', className)}>
      {onJobChange && jobOnly.length > 0 && (
        <div role="status" className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md bg-amber-500/10 px-2 py-1.5 text-xs">
          <span>{jobOnly.length === 1 ? '1 value' : `${jobOnly.length} values`} only for this job</span>
          <button type="button" className="font-medium underline underline-offset-2" onClick={() => keep()}>
            Save as defaults for {forAll}
          </button>
          <button type="button" className="text-muted-foreground underline underline-offset-2" onClick={() => onJobChange({})}>
            Reset
          </button>
        </div>
      )}
      {!onJobChange && <p className="text-[11px] text-muted-foreground">Changes here are saved for every job with {forAll}.</p>}
      {shown.map(row)}
      {advanced.length > 0 && (
        <>
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
            className="mt-1 flex items-center gap-2 rounded-[12px] border border-outline-variant/70 bg-surface-container px-3 py-2 text-left text-[13px] font-medium text-on-surface transition-colors hover:bg-surface-container-high">
            <ChevronRight aria-hidden className={cn('size-3.5 transition-transform', open && 'rotate-90')} />
            Advanced · {advanced.length} values
            {changedInAdvanced > 0 && <span className="text-amber-600 dark:text-amber-400">· {changedInAdvanced} changed</span>}
          </button>
          {open && advanced.map(row)}
        </>
      )}
    </div>
  );
}

/**
 * One cutting value as a small field where it acts (the open operation): applied on Enter or leaving it, to this job
 * for the job's main bit, else saved for the bit + material. It names where the value comes from in its title.
 */
export function InlineCuttingValue({
  bit,
  material,
  job,
  onJobChange,
  field,
}: {
  bit: LibraryTool;
  material: MaterialKey;
  job?: Partial<CuttingData>;
  onJobChange?: (job: Partial<CuttingData>) => void;
  field: CuttingField;
}) {
  const id = useId();
  const saved = useCuttingData(s => savedCuttingFor(s.saved, bit, material));
  const { save } = useCuttingData.getState();
  const { values, source } = resolveCutting(bit, material, saved, job);
  const { label, unit, min } = kCuttingLabels[field];
  return (
    <span className="inline-flex items-center gap-1.5" title={`${label}: ${kSourceLabels[source[field]]}`}>
      <NumberInput
        id={id}
        aria-label={label}
        className={cn('h-7 w-20 px-1.5 text-xs', source[field] === 'job' && 'border-amber-500/70')}
        digits={3}
        value={values[field]}
        min={min ?? 0}
        minExclusive={min === undefined}
        unit={unit.split(' ')[0]}
        onCommit={v =>
          onJobChange ? onJobChange({ ...job, [field]: v }) : save(cuttingKey(bit, material), { [field]: v } as Partial<CuttingData>)
        }
      />
      <span className="text-muted-foreground">{unit.split(' ')[0]}</span>
    </span>
  );
}
