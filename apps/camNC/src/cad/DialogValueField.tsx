import { CadValueInput } from './CadValueInput';

/** One labelled length or count field of a step dialog, as the Joint and Boolean dialogs lay them out. */
export function DialogValueField({
  label,
  value,
  onChange,
  placeholder,
  unit,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  /** The length unit shown after it, or null for a plain count. */
  unit: string | null;
}) {
  return (
    <label className="cad-part-cut-clearance">
      {label}
      <CadValueInput
        bare
        {...(unit === null && { unit: 'scalar' as const })}
        value={value}
        placeholder={placeholder}
        aria-label={label}
        spellCheck={false}
        onChange={event => onChange(event.target.value)}
      />
      {unit}
    </label>
  );
}
