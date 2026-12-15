'use client';

import { cn } from '@wbcnc/ui/lib/utils';
import * as React from 'react';

export interface SwitchProps {
  id?: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  size?: 'sm' | 'md';
  className?: string;
  children?: React.ReactNode;
  'aria-label'?: string;
  'aria-labelledby'?: string;
}

/**
 * Material Design 3 Switch: tonal outline track with smaller handle when off,
 * primary filled track with expanded on-primary handle when on.
 */
function Switch({
  id,
  checked,
  onCheckedChange,
  disabled = false,
  size = 'md',
  className,
  children,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
}: SwitchProps) {
  const autoId = React.useId();
  const labelId = React.useId();
  const switchId = id ?? autoId;

  const hasLabel = children !== undefined && children !== null && children !== false && children !== '';

  return (
    <div data-slot="switch-wrapper" className={cn('inline-flex items-center gap-2', disabled && 'opacity-38', className)}>
      <button
        id={switchId}
        type="button"
        role="switch"
        data-slot="switch"
        data-state={checked ? 'checked' : 'unchecked'}
        aria-checked={checked}
        aria-label={ariaLabel}
        aria-labelledby={!ariaLabel && hasLabel ? labelId : ariaLabelledBy}
        disabled={disabled}
        onClick={() => onCheckedChange(!checked)}
        className={cn(
          'relative inline-flex shrink-0 cursor-pointer items-center rounded-full border-2 transition-[background-color,border-color] duration-200 ease-[cubic-bezier(0.2,0,0,1)] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:pointer-events-none',
          size === 'sm' ? 'h-5 w-9' : 'h-6 w-11',
          checked ? 'border-primary bg-primary' : 'border-outline bg-surface-container-highest'
        )}>
        <span
          data-slot="switch-thumb"
          aria-hidden="true"
          className={cn(
            'pointer-events-none block rounded-full transition-[transform,width,height,background-color] duration-200 ease-[cubic-bezier(0.2,0,0,1)]',
            size === 'sm'
              ? checked
                ? 'size-3.5 translate-x-[17px] bg-on-primary'
                : 'size-2.5 translate-x-[3px] bg-outline'
              : checked
                ? 'size-4 translate-x-[21px] bg-on-primary'
                : 'size-3 translate-x-[4px] bg-outline'
          )}
        />
      </button>
      {hasLabel && (
        <label
          id={labelId}
          htmlFor={switchId}
          className={cn('cursor-pointer select-none text-on-surface', disabled && 'pointer-events-none')}>
          {children}
        </label>
      )}
    </div>
  );
}

export { Switch };
