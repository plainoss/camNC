import * as React from 'react';

import { cn } from '@wbcnc/ui/lib/utils';

function Textarea({ className, ...props }: React.ComponentProps<'textarea'>) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        'border-outline/75 hover:border-on-surface placeholder:text-on-surface-variant/75 focus-visible:border-primary focus-visible:ring-1 focus-visible:ring-primary aria-invalid:border-error aria-invalid:ring-1 aria-invalid:ring-error/40 bg-surface-container-lowest dark:bg-surface-container-highest/55 text-on-surface flex field-sizing-content min-h-16 w-full rounded-[8px] border px-3 py-2 text-base transition-[border-color,box-shadow,background-color] duration-150 outline-none disabled:cursor-not-allowed disabled:opacity-38 md:text-sm',
        className
      )}
      {...props}
    />
  );
}

export { Textarea };
