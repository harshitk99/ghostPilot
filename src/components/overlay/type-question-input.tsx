'use client';
import { useEffect, useRef, useState } from 'react';
import { CornerDownLeft } from 'lucide-react';
import { Input } from '@/components/ui/input';
import type { SessionApi } from '@/engine/session';
import { focusOverlayForTyping, releaseOverlayFocus } from '@/lib/windows';
import { useOverlayUi } from '@/stores/overlay-ui';

/**
 * Typed question (§10.1): on open the overlay becomes focusable and the input is focused;
 * Enter sends via session.askTyped, Enter/Esc close and make the overlay non-focusable again.
 */
/** Blur events this soon after opening are ignored (focus hand-off flicker). */
export const BLUR_GRACE_MS = 300;

export function TypeQuestionInput({ api }: { api: SessionApi }) {
  const open = useOverlayUi((s) => s.typingOpen);
  if (!open) return null;
  return <TypeQuestionField api={api} />;
}

function TypeQuestionField({ api }: { api: SessionApi }) {
  const closeTyping = useOverlayUi((s) => s.closeTyping);
  const [value, setValue] = useState('');
  const ref = useRef<HTMLInputElement>(null);
  const openedAt = useRef(0);

  useEffect(() => {
    let cancelled = false;
    openedAt.current = performance.now();
    ref.current?.focus();
    void focusOverlayForTyping().then(() => {
      if (!cancelled) ref.current?.focus();
    });
    // Window-level blur: the user went back to the meeting app (clicking inside the overlay first
    // blurs only the input and would leave the overlay focusable). Ignore the hand-off flicker.
    const onWindowBlur = () => {
      if (performance.now() - openedAt.current < BLUR_GRACE_MS) return;
      useOverlayUi.getState().closeTyping();
      void releaseOverlayFocus();
    };
    window.addEventListener('blur', onWindowBlur);
    return () => {
      cancelled = true;
      window.removeEventListener('blur', onWindowBlur);
      // Unmount for any reason (Enter, Esc, panic, route change): hand focus back.
      void releaseOverlayFocus();
    };
  }, []);

  const close = () => {
    closeTyping();
    void releaseOverlayFocus();
  };

  return (
    <div className="border-t border-white/[0.08] px-3 py-2">
      <div className="relative">
        <Input
          ref={ref}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder="Ask about your files or the call"
          aria-label="Type a question"
          className="h-9 pr-8 text-[13px]"
          onBlur={() => {
            // The window can blink out of focus while it becomes focusable: ignore blur right after open.
            if (performance.now() - openedAt.current < BLUR_GRACE_MS) {
              setTimeout(() => ref.current?.focus(), 0);
              return;
            }
            // Close only when the whole overlay lost focus (user went back to the meeting app).
            setTimeout(() => {
              if (!document.hasFocus()) close();
            }, 0);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              const q = value.trim();
              if (q) api.askTyped(q);
              close();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              close();
            }
          }}
        />
        <CornerDownLeft className="pointer-events-none absolute right-2.5 top-1/2 size-3.5 -translate-y-1/2 text-zinc-500" />
      </div>
      <p className="mt-1 text-[10.5px] text-zinc-500">Enter to ask, Esc to close</p>
    </div>
  );
}
