import type { SessionStatus } from '@/shared/types';
import { cn } from '@/lib/utils';

export const STATUS_LABEL: Record<SessionStatus, string> = {
  idle: 'Ready',
  starting: 'Starting',
  listening: 'Listening',
  paused: 'Paused',
  stopping: 'Stopping',
  error: 'Error',
};

const DOT: Record<SessionStatus, string> = {
  idle: 'bg-label-3',
  starting: 'bg-amber-400 animate-pulse',
  listening: 'bg-emerald-400',
  paused: 'bg-amber-400',
  stopping: 'bg-label-2 animate-pulse',
  error: 'bg-red-500',
};

export function StatusDot({ status, className }: { status: SessionStatus; className?: string }) {
  return (
    <span className={cn('relative inline-flex size-2', className)} aria-label={STATUS_LABEL[status]}>
      <span className={cn('relative inline-flex size-2 rounded-full', DOT[status])} />
    </span>
  );
}
