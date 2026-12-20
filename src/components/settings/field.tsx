'use client';
import { useState } from 'react';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';

export function Section({ title, description, children }: { title?: string; description?: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-col gap-0.5">
        {title && <h2 className="text-[13px] font-semibold text-label">{title}</h2>}
        {description && <p className="text-[12.5px] leading-snug text-label-2">{description}</p>}
      </div>
      <div className="flex flex-col divide-y divide-separator rounded-[10px] bg-cell">
        {children}
      </div>
    </section>
  );
}

export function Row({
  label,
  hint,
  htmlFor,
  children,
  className,
}: {
  label: React.ReactNode;
  hint?: React.ReactNode;
  htmlFor?: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex items-center gap-4 px-3.5 py-3', className)}>
      <div className="min-w-0 flex-1">
        <Label htmlFor={htmlFor}>{label}</Label>
        {hint && <p className="mt-0.5 text-[12px] leading-snug text-label-3">{hint}</p>}
      </div>
      <div className="flex shrink-0 items-center gap-2">{children}</div>
    </div>
  );
}

export function SwitchRow({
  id,
  label,
  hint,
  checked,
  onChange,
}: {
  id: string;
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <Row label={label} hint={hint} htmlFor={id}>
      <Switch id={id} checked={checked} onCheckedChange={onChange} />
    </Row>
  );
}

/** Text input that commits on blur or Enter (avoids saving on every keystroke). */
export function CommitInput({
  value,
  onCommit,
  validate,
  className,
  ...props
}: Omit<React.ComponentProps<typeof Input>, 'value' | 'onChange' | 'defaultValue'> & {
  value: string;
  onCommit: (v: string) => void;
  validate?: (v: string) => string | null;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const shown = draft ?? value;

  const commit = () => {
    if (draft === null) return;
    const v = draft.trim();
    const err = validate?.(v) ?? null;
    setError(err);
    if (err) return;
    setDraft(null);
    if (v !== value) onCommit(v);
  };

  return (
    <div className="flex flex-col items-end gap-1">
      <Input
        {...props}
        value={shown}
        aria-invalid={error ? true : undefined}
        className={cn(error && 'border-red-400/70', className)}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit();
          if (e.key === 'Escape') {
            setDraft(null);
            setError(null);
          }
        }}
      />
      {error && <span className="text-[11px] text-red-300">{error}</span>}
    </div>
  );
}

export function DesktopOnlyNote() {
  return (
    <p className="rounded-md border border-amber-400/20 bg-amber-500/10 px-3 py-2 text-[12px] text-amber-200">
      Running in a browser preview. This needs the desktop app.
    </p>
  );
}
