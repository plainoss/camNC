import { lengthUnitScale, useDesignUnits } from './designUnits';
import { CAD_MIN_THICKNESS, cadValueHasUnit, type CadLengthUnit, type CadValueScope } from '@wbcnc/cad';
import { useEffect, useId, useRef, useState } from 'react';
import { CadValueInput } from './CadValueInput';
import { variableDefinition } from './variableFields';
import './cadThicknessField.css';

export interface CadThicknessFieldProps {
  value: number;
  /** The thickness as typed, shown in place of the value. */
  expression?: string;
  variables?: CadValueScope;
  onCommit: (value: number, expression?: string) => void;
  /** Preview valid text immediately, keeping unfinished expressions in the field. */
  livePreview?: boolean;
  onDone?: () => void;
  onValidityChange?: (valid: boolean) => void;
  /** A negative depth is taken, for its owner to turn the other way, as an extrude's depth is. */
  allowNegative?: boolean;
}

/**
 * The minimum thickness in the design's unit, to two significant digits and at least three decimals. It's rounded up,
 * not to the nearest or down, so the value it gives is one the field takes: 0.1 mm is `0.004` in, where `0.003` in
 * would be refused.
 */
function minimumText(lengthUnit: CadLengthUnit) {
  const value = CAD_MIN_THICKNESS / lengthUnitScale(lengthUnit);
  const decimals = Math.max(3, 1 - Math.floor(Math.log10(value)));
  const step = 10 ** decimals;
  return `${+(Math.ceil(value * step - 1e-9) / step).toFixed(decimals)} ${lengthUnit}`;
}

function displayThicknessExpression(expression: string | undefined, lengthUnit: CadLengthUnit): string | undefined {
  if (!expression) return expression;
  const match = /^\(([^()]+)\)\s*(mm|cm|m|in|ft)$/.exec(expression.trim());
  if (!match || match[2] !== lengthUnit || cadValueHasUnit(match[1]!)) return expression;
  return match[1]!.trim();
}

function thicknessValue(
  text: string,
  variables: CadValueScope | undefined,
  { parseCadValue, lengthUnit }: ReturnType<typeof useDesignUnits>,
  allowNegative = false
): { value: number; expression?: string } | { error: string } {
  const parsed = parseCadValue(text, { unit: 'mm', variables });
  if ('error' in parsed) return parsed;
  const size = allowNegative ? Math.abs(parsed.value) : parsed.value;
  // Where it can go either way, nothing at all is taken too: the step then fails on its row, as the reference has it.
  if (allowNegative && parsed.value === 0) return parsed;
  return size >= CAD_MIN_THICKNESS ? parsed : { error: `Thickness must be at least ${minimumText(lengthUnit)}.` };
}

/** Invalid drafts stay visible until corrected or explicitly canceled; blur never moves focus. */
export function CadThicknessField({
  value,
  expression,
  variables,
  onCommit,
  onDone,
  onValidityChange,
  livePreview = false,
  allowNegative = false,
}: CadThicknessFieldProps) {
  const units = useDesignUnits();
  const { lengthText, lengthUnit } = units;
  const id = useId();
  const typed = displayThicknessExpression(expression, lengthUnit) ?? lengthText(value);
  const [text, setText] = useState(typed);
  const [error, setError] = useState<string | null>(null);
  const dirty = useRef(false);
  const previousValue = useRef(typed);
  const validityCallback = useRef(onValidityChange);
  const lastValidity = useRef<boolean | undefined>(undefined);
  // `#name = value` is taken as its value, which the field uses once it has made the variable.
  const definition = variableDefinition(text);
  const valid = !('error' in thicknessValue(definition ? definition.expression : text, variables, units, allowNegative));
  useEffect(() => {
    validityCallback.current = onValidityChange;
    if (lastValidity.current !== valid) {
      lastValidity.current = valid;
      onValidityChange?.(valid);
    }
  }, [valid, onValidityChange]);
  useEffect(
    () => () => {
      validityCallback.current?.(true);
    },
    []
  );
  useEffect(() => {
    if (previousValue.current === typed) return;
    previousValue.current = typed;
    if (!dirty.current) {
      setText(typed);
      setError(null);
    }
  }, [typed]);

  const commit = () => {
    const parsed = thicknessValue(text, variables, units, allowNegative);
    if ('error' in parsed) {
      setError(parsed.error);
      return false;
    }
    dirty.current = false;
    setText(displayThicknessExpression(parsed.expression, lengthUnit) ?? lengthText(parsed.value));
    setError(null);
    if (parsed.value !== value || parsed.expression !== expression) onCommit(parsed.value, parsed.expression);
    return true;
  };

  return (
    <div className="cad-thickness-field">
      <label className="cad-number-field" htmlFor={id}>
        Thickness
        <span>
          <CadValueInput
            id={id}
            type="text"
            inputMode="decimal"
            value={text}
            aria-invalid={error ? true : undefined}
            aria-describedby={`${id}-hint${error ? ` ${id}-error` : ''}`}
            onChange={event => {
              const next = event.target.value;
              dirty.current = true;
              setText(next);
              const nextDef = variableDefinition(next);
              const parsed = thicknessValue(nextDef ? nextDef.expression : next, variables, units, allowNegative);
              setError('error' in parsed ? parsed.error : null);
              // Keep the literal draft while previewing; normalizing it here would interrupt units and expressions.
              if (livePreview && !nextDef && !('error' in parsed) && (parsed.value !== value || parsed.expression !== expression))
                onCommit(parsed.value, parsed.expression);
            }}
            onBlur={() => {
              if (dirty.current) commit();
            }}
            onKeyDown={event => {
              // In a step's dialog, Enter and Escape go on to the dialog: Enter again accepts it, Escape cancels it.
              const inDialog = !!event.currentTarget.closest('.cad-feature-dialog');
              if (!(inDialog && (event.key === 'Enter' || event.key === 'Escape'))) event.stopPropagation();
              if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
              if (event.key === 'Enter') {
                event.preventDefault();
                if (commit() && !inDialog) {
                  event.currentTarget.blur();
                  onDone?.();
                }
              } else if (event.key === 'Escape') {
                event.preventDefault();
                dirty.current = false;
                setText(typed);
                setError(null);
                if (inDialog) return;
                event.currentTarget.blur();
                onDone?.();
              }
            }}
          />
        </span>
      </label>
      <p id={`${id}-hint`} className="cad-thickness-hint">
        {minimumText(lengthUnit)} minimum. Units, arithmetic and variables accepted.
      </p>
      {error && (
        <p id={`${id}-error`} role="alert" className="cad-thickness-error">
          {error}
        </p>
      )}
    </div>
  );
}
