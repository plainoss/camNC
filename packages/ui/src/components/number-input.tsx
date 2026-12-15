'use client';

import { Input } from '@wbcnc/ui/components/input';
import { Label } from '@wbcnc/ui/components/label';
import { cn } from '@wbcnc/ui/lib/utils';
import * as React from 'react';

export interface NumberInputProps {
  id?: string;
  label?: React.ReactNode;
  value?: number;
  onValueChange?: (value: number | undefined) => void;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  formatOptions?: Intl.NumberFormatOptions;
  placeholder?: string;
  disabled?: boolean;
  isDisabled?: boolean;
  className?: string;
  inputClassName?: string;
  'aria-label'?: string;
}

function decimalPlaces(n: number): number {
  const s = String(n);
  const exp = s.indexOf('e-');
  if (exp !== -1) return Number(s.slice(exp + 2));
  const dot = s.indexOf('.');
  return dot === -1 ? 0 : s.length - dot - 1;
}

function parseNumeric(raw: string): number {
  const trimmed = raw.trim();
  if (trimmed === '') return Number.NaN;
  const normalized = trimmed.includes(',') && !trimmed.includes('.') ? trimmed.replace(',', '.') : trimmed;
  return Number(normalized);
}

function resolveUnit(unit?: string, formatOptions?: Intl.NumberFormatOptions): string | undefined {
  if (unit !== undefined) return unit;
  if (formatOptions?.style === 'unit' && formatOptions.unit) {
    try {
      const part = new Intl.NumberFormat('en-US', formatOptions).formatToParts(0).find(p => p.type === 'unit');
      if (part?.value) return part.value;
    } catch {
      return formatOptions.unit;
    }
    return formatOptions.unit;
  }
  return undefined;
}

function formatNumber(value: number | undefined, formatOptions?: Intl.NumberFormatOptions): string {
  if (value === undefined) return '';
  if (formatOptions?.minimumFractionDigits === undefined && formatOptions?.maximumFractionDigits === undefined) {
    return String(value);
  }
  const options: Intl.NumberFormatOptions = {
    useGrouping: false,
    ...(formatOptions.minimumFractionDigits !== undefined && {
      minimumFractionDigits: formatOptions.minimumFractionDigits,
    }),
    ...(formatOptions.maximumFractionDigits !== undefined && {
      maximumFractionDigits: formatOptions.maximumFractionDigits,
    }),
  };
  return new Intl.NumberFormat('en-US', options).format(value);
}

/**
 * Material Design 3 outlined numeric field with optional label and trailing unit suffix.
 * Uses a text-backed ARIA spinbutton so arbitrary decimal precision (e.g. 3.175 mm) is
 * never blocked by native HTML5 step validation while ArrowUp/ArrowDown still step cleanly.
 */
function NumberInput({
  id,
  label,
  value,
  onValueChange,
  min,
  max,
  step = 1,
  unit,
  formatOptions,
  placeholder,
  disabled,
  isDisabled,
  className,
  inputClassName,
  'aria-label': ariaLabel,
}: NumberInputProps) {
  const autoId = React.useId();
  const inputId = id ?? autoId;
  const resolvedDisabled = Boolean(isDisabled ?? disabled);
  const resolvedUnit = React.useMemo(() => resolveUnit(unit, formatOptions), [unit, formatOptions]);
  // Normalize non-finite values (NaN, ±Infinity) to undefined so synced comparison never loops on NaN !== NaN.
  const normalizedValue = value !== undefined && Number.isFinite(value) ? value : undefined;
  const [draft, setDraft] = React.useState<string | null>(null);
  const [synced, setSynced] = React.useState<{ prop: number | undefined; emitted: number | undefined }>({
    prop: normalizedValue,
    emitted: normalizedValue,
  });

  if (normalizedValue !== synced.prop) {
    const isExternal = normalizedValue !== synced.emitted;
    setSynced({ prop: normalizedValue, emitted: normalizedValue });
    if (isExternal && draft !== null) {
      setDraft(null);
    }
  }

  const formattedValue = formatNumber(normalizedValue, formatOptions);
  const displayed = draft ?? formattedValue;

  const clamp = (n: number) => {
    let next = n;
    if (min !== undefined && next < min) next = min;
    if (max !== undefined && next > max) next = max;
    return next;
  };

  const roundForFormat = (n: number) => {
    if (formatOptions?.maximumFractionDigits === undefined) return n;
    const factor = 10 ** Math.min(10, formatOptions.maximumFractionDigits);
    return Math.round(n * factor) / factor;
  };

  const inRange = (n: number) => (min === undefined || n >= min) && (max === undefined || n <= max);

  const emit = (next: number | undefined) => {
    setSynced({ prop: normalizedValue, emitted: next });
    onValueChange?.(next);
  };

  const resetEmitted = () => {
    if (synced.emitted !== normalizedValue) {
      setSynced({ prop: normalizedValue, emitted: normalizedValue });
    }
  };

  const commitDraft = () => {
    if (draft === null) return;
    const trimmed = draft.trim();
    setDraft(null);
    if (trimmed === '') {
      if (normalizedValue !== undefined && synced.emitted !== undefined) emit(undefined);
      else resetEmitted();
      return;
    }
    const parsed = parseNumeric(trimmed);
    if (Number.isFinite(parsed)) {
      const clamped = roundForFormat(clamp(parsed));
      if (clamped !== normalizedValue) emit(clamped);
      else resetEmitted();
    } else {
      resetEmitted();
    }
  };

  const stepBy = (delta: number) => {
    const current = draft !== null ? parseNumeric(draft) : normalizedValue;
    const base = current !== undefined && Number.isFinite(current) ? current : (min ?? 0);
    const precision = Math.min(10, Math.max(decimalPlaces(base), decimalPlaces(step), formatOptions?.maximumFractionDigits ?? 0));
    const factor = 10 ** precision;
    const next = clamp(Math.round((base + delta) * factor) / factor);
    setDraft(null);
    if (next !== normalizedValue) emit(next);
    else resetEmitted();
  };

  return (
    <div data-slot="number-input" className={cn('flex flex-col gap-1.5', className)}>
      {label !== undefined && (
        <Label htmlFor={inputId} className={cn('text-xs font-medium text-on-surface-variant', resolvedDisabled && 'opacity-50')}>
          {label}
        </Label>
      )}
      <div className="relative flex items-center">
        <Input
          id={inputId}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          role="spinbutton"
          aria-valuenow={normalizedValue}
          aria-valuetext={resolvedUnit && normalizedValue !== undefined ? `${formattedValue} ${resolvedUnit}` : undefined}
          aria-valuemin={min}
          aria-valuemax={max}
          disabled={resolvedDisabled}
          placeholder={placeholder}
          aria-label={ariaLabel}
          value={displayed}
          className={cn('font-mono tabular-nums', resolvedUnit && 'pr-10', inputClassName)}
          onChange={e => {
            const raw = e.target.value;
            setDraft(raw);
            if (raw.trim() === '') {
              if (synced.emitted !== undefined) emit(undefined);
              return;
            }
            const parsed = parseNumeric(raw);
            if (Number.isFinite(parsed) && inRange(parsed) && parsed !== synced.emitted) {
              emit(parsed);
            }
          }}
          onKeyDown={e => {
            if (e.key === 'ArrowUp') {
              e.preventDefault();
              stepBy(step);
            } else if (e.key === 'ArrowDown') {
              e.preventDefault();
              stepBy(-step);
            } else if (e.key === 'Home' && min !== undefined) {
              e.preventDefault();
              setDraft(null);
              if (min !== normalizedValue) emit(min);
              else resetEmitted();
            } else if (e.key === 'End' && max !== undefined) {
              e.preventDefault();
              setDraft(null);
              if (max !== normalizedValue) emit(max);
              else resetEmitted();
            } else if (e.key === 'Enter') {
              commitDraft();
            } else if (e.key === 'Escape') {
              setDraft(null);
              resetEmitted();
            }
          }}
          onBlur={commitDraft}
        />
        {resolvedUnit && (
          <span aria-hidden="true" className="pointer-events-none absolute right-3 font-mono text-xs text-on-surface-variant select-none">
            {resolvedUnit}
          </span>
        )}
      </div>
    </div>
  );
}

export { NumberInput };
