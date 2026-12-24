import { Input } from '@wbcnc/ui/components/input';
import { cn } from '@wbcnc/ui/lib/utils';
import { useEffect, useRef, useState } from 'react';
import { fmtDecimal, numberProblem, parseDecimal, type NumberRange } from './numberFormat';

/**
 * A number field of the CAM steps: a text field (a `type=number` field shows the locale's comma, "0,3") that always
 * shows dot decimals and takes a comma too. A value out of range or no number stays in the field with an inline
 * error until it is fixed (or Escape); valid values are passed on as they are typed (`commit="change"`) or when the
 * field is left (`commit="blur"`, also on Enter).
 */
export function NumberInput({
  id,
  value,
  onCommit,
  commit = 'blur',
  digits = 2,
  empty,
  resetKey,
  hideError,
  onProblemChange,
  placeholder,
  className,
  'aria-describedby': describedBy,
  'aria-label': ariaLabel,
  ...range
}: NumberRange & {
  id: string;
  value: number;
  onCommit: (v: number) => void;
  commit?: 'change' | 'blur';
  digits?: number;
  /** Show the field empty (with the placeholder) until something is typed, e.g. the size of an empty fitted board. */
  empty?: boolean;
  /** Incrementing clears any stale draft when the input is not focused. */
  resetKey?: number;
  /** Suppress rendering the inline error element when a parent displays it in a dedicated row. */
  hideError?: boolean;
  onProblemChange?: (problem: string | null, errorId: string) => void;
  placeholder?: string;
  className?: string;
  'aria-describedby'?: string;
  'aria-label'?: string;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const selfCommittedRef = useRef<number | null>(null);
  const onProblemRef = useRef(onProblemChange);
  onProblemRef.current = onProblemChange;
  const [draft, setDraft] = useState<string | null>(null);
  const problem = draft === null ? null : numberProblem(draft, range);
  const errorId = `${id}-error`;

  useEffect(() => {
    if (document.activeElement === inputRef.current) return;
    if (selfCommittedRef.current === value) {
      selfCommittedRef.current = null;
      return;
    }
    selfCommittedRef.current = null;
    setDraft(null);
  }, [value, empty, resetKey]);

  useEffect(() => {
    onProblemRef.current?.(problem, errorId);
  }, [problem, errorId]);

  useEffect(() => () => onProblemRef.current?.(null, errorId), [errorId]);

  const take = (text: string) => {
    const v = parseDecimal(text);
    if (!numberProblem(text, range) && v !== value) {
      selfCommittedRef.current = v;
      onCommit(v);
    }
  };
  return (
    <>
      <Input
        ref={inputRef}
        id={id}
        type="text"
        inputMode="decimal"
        autoComplete="off"
        className={cn('font-mono', className)}
        value={draft ?? (empty ? '' : fmtDecimal(value, digits))}
        placeholder={placeholder}
        aria-label={ariaLabel}
        aria-invalid={problem ? true : undefined}
        // Showing the saved value, the field has no typing of its own to undo: a step's ⌘Z can undo its last edit instead.
        data-saved={draft === null ? '' : undefined}
        aria-describedby={[problem && errorId, describedBy].filter(Boolean).join(' ') || undefined}
        onChange={e => {
          setDraft(e.target.value);
          if (commit === 'change') take(e.target.value);
        }}
        onBlur={() => {
          if (draft === null) return;
          if (commit === 'blur') take(draft);
          selfCommittedRef.current = null;
          // A valid value is shown formatted again; an invalid one stays, with its error.
          if (!numberProblem(draft, range)) setDraft(null);
        }}
        onKeyDown={e => {
          if (e.key === 'Enter') e.currentTarget.blur();
          if (e.key === 'Escape') {
            selfCommittedRef.current = null;
            setDraft(null);
          }
        }}
      />
      {problem && !hideError && (
        <p id={errorId} className="text-xs text-destructive">
          {problem}
        </p>
      )}
    </>
  );
}
