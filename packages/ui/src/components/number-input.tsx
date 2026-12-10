'use client';

import { Input } from '@wbcnc/ui/components/input';
import { Label } from '@wbcnc/ui/components/label';
import { cn } from '@wbcnc/ui/lib/utils';
import * as React from 'react';

export interface NumberInputProps {
  label?: string;
  value?: number;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  formatOptions?: Intl.NumberFormatOptions;
  onValueChange?: (value: number | undefined) => void;
  placeholder?: string;
  disabled?: boolean;
  isDisabled?: boolean;
  id?: string;
  className?: string;
  'aria-label'?: string;
}

function clamp(n: number, min?: number, max?: number): number {
  let result = n;
  if (min !== undefined && result < min) result = min;
  if (max !== undefined && result > max) result = max;
  return result;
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
  if (value === undefined || !Number.isFinite(value)) return '';
  const options: Intl.NumberFormatOptions = {
    useGrouping: false,
    ...(formatOptions?.minimumFractionDigits !== undefined && {
      minimumFractionDigits: formatOptions.minimumFractionDigits,
    }),
    ...(formatOptions?.maximumFractionDigits !== undefined && {
      maximumFractionDigits: formatOptions.maximumFractionDigits,
    }),
  };
  return new Intl.NumberFormat('en-US', options).format(value);
}

function parseNumberText(text: string): number | undefined {
  const normalized = text.trim().replace(',', '.');
  if (!normalized || normalized === '-' || normalized === '.' || normalized === '-.') return undefined;
  const n = Number(normalized);
  return Number.isFinite(n) ? n : undefined;
}

function stepDecimals(step: number, formatOptions?: Intl.NumberFormatOptions): number {
  const stepStr = String(step);
  const dot = stepStr.indexOf('.');
  const fromStep = dot >= 0 ? stepStr.length - dot - 1 : 0;
  return Math.max(fromStep, formatOptions?.maximumFractionDigits ?? 0);
}

function roundToPrecision(n: number, decimals: number): number {
  const factor = 10 ** Math.min(decimals, 10);
  return Math.round(n * factor) / factor;
}

function NumberInput({
  label,
  value,
  min,
  max,
  step = 1,
  unit,
  formatOptions,
  onValueChange,
  placeholder,
  disabled,
  isDisabled,
  id,
  className,
  'aria-label': ariaLabel,
}: NumberInputProps) {
  const generatedId = React.useId();
  const inputId = id ?? generatedId;
  const resolvedDisabled = Boolean(isDisabled ?? disabled);
  const resolvedUnit = React.useMemo(() => resolveUnit(unit, formatOptions), [unit, formatOptions]);
  const [draft, setDraft] = React.useState<string | null>(null);

  const commitText = (text: string) => {
    const trimmed = text.trim();
    if (trimmed === '') {
      onValueChange?.(undefined);
      return;
    }
    const parsed = parseNumberText(trimmed);
    if (parsed === undefined) return;
    let clamped = clamp(parsed, min, max);
    if (formatOptions?.maximumFractionDigits !== undefined) {
      clamped = roundToPrecision(clamped, formatOptions.maximumFractionDigits);
    }
    onValueChange?.(clamped);
  };

  const handleStep = (direction: 1 | -1) => {
    const base = (draft !== null ? parseNumberText(draft) : undefined) ?? value ?? min ?? 0;
    const decimals = stepDecimals(step, formatOptions);
    const next = clamp(roundToPrecision(base + direction * step, decimals), min, max);
    setDraft(null);
    onValueChange?.(next);
  };

  const displayValue = draft ?? formatNumber(value, formatOptions);

  return (
    <div className={cn('grid w-full gap-1.5', className)}>
      {label && (
        <Label htmlFor={inputId} className={cn(resolvedDisabled && 'opacity-50')}>
          {label}
        </Label>
      )}
      <div className="relative flex items-center">
        <Input
          id={inputId}
          type="text"
          role="spinbutton"
          inputMode="decimal"
          autoComplete="off"
          aria-label={ariaLabel}
          aria-valuenow={value}
          aria-valuemin={min}
          aria-valuemax={max}
          disabled={resolvedDisabled}
          placeholder={placeholder}
          value={displayValue}
          className={cn('font-mono tabular-nums', resolvedUnit && 'pr-10')}
          onChange={e => {
            const nextText = e.target.value;
            setDraft(nextText);
            if (nextText.trim() === '') {
              onValueChange?.(undefined);
              return;
            }
            const parsed = parseNumberText(nextText);
            if (parsed !== undefined) {
              const withinMin = min === undefined || parsed >= min;
              const withinMax = max === undefined || parsed <= max;
              if (withinMin && withinMax) {
                onValueChange?.(parsed);
              }
            }
          }}
          onBlur={() => {
            if (draft === null) return;
            commitText(draft);
            setDraft(null);
          }}
          onKeyDown={e => {
            if (e.key === 'ArrowUp') {
              e.preventDefault();
              handleStep(1);
            } else if (e.key === 'ArrowDown') {
              e.preventDefault();
              handleStep(-1);
            } else if (e.key === 'Enter') {
              if (draft !== null) {
                commitText(draft);
                setDraft(null);
              }
            } else if (e.key === 'Escape') {
              setDraft(null);
            }
          }}
        />
        {resolvedUnit && (
          <span className="pointer-events-none absolute right-3 text-xs text-muted-foreground select-none">{resolvedUnit}</span>
        )}
      </div>
    </div>
  );
}

export { NumberInput };
