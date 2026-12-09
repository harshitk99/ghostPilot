import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

export const badgeVariants = cva(
  'inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-medium leading-4 [&_svg]:size-3',
  {
    variants: {
      variant: {
        default: 'border-white/10 bg-white/10 text-zinc-200',
        outline: 'border-white/15 text-zinc-300',
        good: 'border-emerald-400/30 bg-emerald-500/15 text-emerald-300',
        improve: 'border-amber-400/30 bg-amber-500/15 text-amber-300',
        wrong: 'border-red-400/30 bg-red-500/15 text-red-300',
        info: 'border-sky-400/30 bg-sky-500/15 text-sky-300',
      },
    },
    defaultVariants: { variant: 'default' },
  },
);

export interface BadgeProps extends React.ComponentProps<'span'>, VariantProps<typeof badgeVariants> {}

export function Badge({ className, variant, ...props }: BadgeProps) {
  return <span data-slot="badge" className={cn(badgeVariants({ variant }), className)} {...props} />;
}
