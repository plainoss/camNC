import * as React from 'react';

import { cn } from '@wbcnc/ui/lib/utils';

function Input({ className, type, ...props }: React.ComponentProps<'input'>) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        'file:text-on-surface placeholder:text-on-surface-variant/75 selection:bg-primary-container selection:text-on-primary-container bg-surface-container-lowest dark:bg-surface-container-highest/55 border-outline/75 hover:border-on-surface flex h-9 w-full min-w-0 rounded-[8px] border px-3 py-1 text-base text-on-surface transition-[border-color,box-shadow,background-color] duration-150 outline-none file:inline-flex file:h-7 file:border-0 file:bg-transparent file:text-sm file:font-medium disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-38 md:text-sm',
        'focus-visible:border-primary focus-visible:ring-1 focus-visible:ring-primary',
        'aria-invalid:border-error aria-invalid:ring-1 aria-invalid:ring-error/40',
        className
      )}
      {...props}
    />
  );
}

export { Input };
