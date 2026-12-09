import { FileText } from 'lucide-react';
import { cn } from '@/lib/utils';

export function SourceChip({ label, className }: { label: string; className?: string }) {
  return (
    <span
      className={cn(
        'inline-flex max-w-full items-center gap-1 rounded border border-white/10 bg-white/[0.06] px-1.5 py-px text-[10.5px] text-zinc-300',
        className,
      )}
      title={label}
    >
      <FileText className="size-2.5 shrink-0 text-zinc-400" />
      <span className="truncate">{label}</span>
    </span>
  );
}
