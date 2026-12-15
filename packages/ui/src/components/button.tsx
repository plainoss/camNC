import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import * as React from 'react';

import { cn } from '@wbcnc/ui/lib/utils';

const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-full text-sm font-medium tracking-[0.01em] transition-[background-color,box-shadow,border-color,color,transform] duration-200 ease-[cubic-bezier(0.2,0,0,1)] active:scale-[0.98] disabled:pointer-events-none disabled:opacity-38 [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4 shrink-0 [&_svg]:shrink-0 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary aria-invalid:border-error",
  {
    variants: {
      variant: {
        // M3 Filled Button
        default:
          'bg-primary text-on-primary shadow-none hover:shadow-elevation-1 hover:bg-[color-mix(in_oklab,var(--md-sys-color-primary)_92%,var(--md-sys-color-on-primary))]',
        // M3 Error Filled Button
        destructive:
          'bg-error text-on-error shadow-none hover:shadow-elevation-1 hover:bg-[color-mix(in_oklab,var(--md-sys-color-error)_92%,var(--md-sys-color-on-error))]',
        // M3 Outlined Button
        outline:
          'border border-outline bg-transparent text-primary hover:bg-[color-mix(in_oklab,var(--md-sys-color-primary)_8%,transparent)] active:bg-[color-mix(in_oklab,var(--md-sys-color-primary)_12%,transparent)]',
        // M3 Filled Tonal Button
        secondary:
          'bg-secondary-container text-on-secondary-container hover:shadow-elevation-1 hover:bg-[color-mix(in_oklab,var(--md-sys-color-secondary-container)_92%,var(--md-sys-color-on-secondary-container))]',
        // M3 Elevated Button
        elevated:
          'bg-surface-container-low text-primary shadow-elevation-1 hover:shadow-elevation-2 hover:bg-[color-mix(in_oklab,var(--md-sys-color-surface-container-low)_92%,var(--md-sys-color-primary))]',
        // M3 Text Button
        ghost: 'text-on-surface-variant hover:bg-[color-mix(in_oklab,var(--md-sys-color-on-surface)_8%,transparent)] hover:text-on-surface',
        link: 'text-primary underline-offset-4 hover:underline',
      },
      size: {
        default: 'h-9 px-5 py-2 has-[>svg]:px-4',
        sm: 'h-8 gap-1.5 px-3.5 text-xs has-[>svg]:px-3',
        lg: 'h-10 px-6 has-[>svg]:px-5',
        icon: 'size-9',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  }
);

export type ButtonProps = React.ComponentProps<'button'> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean;
  };

function Button({ className, variant, size, asChild = false, ...props }: ButtonProps) {
  const Comp = asChild ? Slot : 'button';

  return <Comp data-slot="button" className={cn(buttonVariants({ variant, size, className }))} {...props} />;
}

export { Button, buttonVariants };
