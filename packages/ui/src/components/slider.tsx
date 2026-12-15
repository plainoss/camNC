'use client';

import * as SliderPrimitive from '@radix-ui/react-slider';
import { cn } from '@wbcnc/ui/lib/utils';
import * as React from 'react';

export interface SliderClassNames {
  base?: string;
  labelWrapper?: string;
  label?: string;
  value?: string;
  track?: string;
  range?: string;
  filler?: string;
  thumb?: string;
}

export interface SliderProps {
  id?: string;
  label?: React.ReactNode;
  value: number;
  minValue?: number;
  maxValue?: number;
  min?: number;
  max?: number;
  step?: number;
  size?: 'sm' | 'md';
  isDisabled?: boolean;
  disabled?: boolean;
  showValue?: boolean;
  getValue?: (value: number) => string;
  onChange: (value: number) => void;
  onChangeEnd?: (value: number) => void;
  className?: string;
  classNames?: SliderClassNames;
  'aria-label'?: string;
  'aria-labelledby'?: string;
  'aria-describedby'?: string;
  'aria-invalid'?: React.AriaAttributes['aria-invalid'];
}

function Slider({
  id,
  label,
  value,
  minValue,
  maxValue,
  min,
  max,
  step = 1,
  size = 'md',
  isDisabled,
  disabled,
  showValue = true,
  getValue,
  onChange,
  onChangeEnd,
  className,
  classNames,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  'aria-describedby': ariaDescribedBy,
  'aria-invalid': ariaInvalid,
}: SliderProps) {
  const generatedLabelId = React.useId();
  const resolvedMin = minValue ?? min ?? 0;
  const resolvedMax = maxValue ?? max ?? 100;
  const resolvedDisabled = isDisabled ?? disabled ?? false;
  const numericValue = Number.isFinite(value) ? value : resolvedMin;
  const formattedValue = getValue ? getValue(numericValue) : String(numericValue);
  const labelId = label ? generatedLabelId : undefined;

  return (
    <div
      data-slot="slider"
      data-disabled={resolvedDisabled ? '' : undefined}
      className={cn('flex w-full flex-col gap-1.5', resolvedDisabled && 'opacity-50', className, classNames?.base)}>
      {label !== undefined && (
        <div className={cn('flex items-center justify-between gap-2', classNames?.labelWrapper)}>
          <span id={labelId} className={cn(size === 'sm' ? 'text-xs' : 'text-sm', 'font-medium text-on-surface', classNames?.label)}>
            {label}
          </span>
          {showValue && (
            <span
              className={cn(size === 'sm' ? 'text-xs' : 'text-sm', 'font-mono tabular-nums text-on-surface-variant', classNames?.value)}>
              {formattedValue}
            </span>
          )}
        </div>
      )}
      <SliderPrimitive.Root
        id={id}
        min={resolvedMin}
        max={resolvedMax}
        step={step}
        disabled={resolvedDisabled}
        value={[numericValue]}
        onValueChange={([next]) => {
          if (next !== undefined) onChange(next);
        }}
        onValueCommit={
          onChangeEnd
            ? ([next]) => {
                if (next !== undefined) onChangeEnd(next);
              }
            : undefined
        }
        className={cn(
          'relative flex w-full touch-none items-center select-none',
          size === 'sm' ? 'h-5' : 'h-6',
          resolvedDisabled && 'pointer-events-none'
        )}>
        <SliderPrimitive.Track
          data-slot="slider-track"
          className={cn(
            'relative w-full grow overflow-hidden rounded-full bg-secondary-container',
            size === 'sm' ? 'h-1' : 'h-1.5',
            classNames?.track
          )}>
          <SliderPrimitive.Range
            data-slot="slider-range"
            className={cn('absolute h-full rounded-full bg-primary', classNames?.filler, classNames?.range)}
          />
        </SliderPrimitive.Track>
        <SliderPrimitive.Thumb
          data-slot="slider-thumb"
          aria-label={ariaLabel}
          aria-labelledby={!ariaLabel ? (ariaLabelledBy ?? labelId) : undefined}
          aria-describedby={ariaDescribedBy}
          aria-invalid={ariaInvalid}
          className={cn(
            'block cursor-pointer rounded-full bg-primary shadow-elevation-1 ring-2 ring-surface transition-[transform,box-shadow] duration-150 ease-[cubic-bezier(0.2,0,0,1)] hover:scale-110 hover:ring-4 hover:ring-primary/20 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:pointer-events-none',
            size === 'sm' ? 'size-3.5' : 'size-4',
            classNames?.thumb
          )}
        />
      </SliderPrimitive.Root>
    </div>
  );
}

export { Slider };
