'use client';

import { Label } from '@wbcnc/ui/components/label';
import { cn } from '@wbcnc/ui/lib/utils';
import * as SliderPrimitive from '@radix-ui/react-slider';
import * as React from 'react';

export interface SliderProps {
  value: number;
  onChange: (value: number) => void;
  onChangeEnd?: (value: number | number[]) => void;
  minValue?: number;
  maxValue?: number;
  min?: number;
  max?: number;
  step?: number;
  label?: string;
  size?: 'sm' | 'md';
  isDisabled?: boolean;
  disabled?: boolean;
  getValue?: (value: number) => string;
  classNames?: {
    base?: string;
    labelWrapper?: string;
    label?: string;
    value?: string;
    track?: string;
    filler?: string;
    thumb?: string;
  };
  'aria-label'?: string;
  id?: string;
  className?: string;
}

function Slider({
  value,
  onChange,
  onChangeEnd,
  minValue,
  maxValue,
  min,
  max,
  step = 1,
  label,
  size = 'md',
  isDisabled,
  disabled,
  getValue,
  classNames,
  'aria-label': ariaLabel,
  id,
  className,
}: SliderProps) {
  const generatedId = React.useId();
  const sliderId = id ?? generatedId;
  const labelId = `${sliderId}-label`;
  const resolvedMin = minValue ?? min ?? 0;
  const resolvedMax = maxValue ?? max ?? 100;
  const resolvedDisabled = Boolean(isDisabled ?? disabled);
  const formattedValue = getValue ? getValue(value) : String(value);

  return (
    <div className={cn('flex w-full flex-col gap-1.5', classNames?.base, className)}>
      {(label || getValue) && (
        <div className={cn('flex items-center justify-between gap-2', classNames?.labelWrapper)}>
          {label ? (
            <Label
              id={labelId}
              htmlFor={sliderId}
              className={cn(size === 'sm' ? 'text-xs' : 'text-sm', resolvedDisabled && 'opacity-50', classNames?.label)}>
              {label}
            </Label>
          ) : (
            <span />
          )}
          <output
            htmlFor={sliderId}
            className={cn(
              'text-muted-foreground tabular-nums',
              size === 'sm' ? 'text-xs' : 'text-sm',
              resolvedDisabled && 'opacity-50',
              classNames?.value
            )}>
            {formattedValue}
          </output>
        </div>
      )}
      <SliderPrimitive.Root
        id={sliderId}
        min={resolvedMin}
        max={resolvedMax}
        step={step}
        value={[value]}
        disabled={resolvedDisabled}
        onValueChange={vals => {
          if (vals[0] !== undefined) onChange(vals[0]);
        }}
        onValueCommit={vals => {
          if (onChangeEnd && vals[0] !== undefined) onChangeEnd(vals[0]);
        }}
        className={cn(
          'relative flex w-full touch-none select-none items-center data-[disabled]:pointer-events-none data-[disabled]:opacity-50',
          size === 'sm' ? 'py-1' : 'py-1.5'
        )}>
        <SliderPrimitive.Track
          className={cn(
            'relative w-full grow overflow-hidden rounded-full bg-secondary',
            size === 'sm' ? 'h-1.5' : 'h-2',
            classNames?.track
          )}>
          <SliderPrimitive.Range className={cn('absolute h-full bg-primary', classNames?.filler)} />
        </SliderPrimitive.Track>
        <SliderPrimitive.Thumb
          aria-label={ariaLabel}
          aria-labelledby={!ariaLabel && label ? labelId : undefined}
          className={cn(
            'block rounded-full border-2 border-primary bg-background shadow-xs ring-ring/50 transition-[color,box-shadow] focus-visible:outline-none focus-visible:ring-[3px] disabled:pointer-events-none disabled:opacity-50',
            size === 'sm' ? 'size-4' : 'size-5',
            classNames?.thumb
          )}
        />
      </SliderPrimitive.Root>
    </div>
  );
}

export { Slider };
