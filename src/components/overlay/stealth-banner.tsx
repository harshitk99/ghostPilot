'use client';
import { EyeOff } from 'lucide-react';
import { useSession } from '@/stores/session';

/** Red "Visible in share" banner when the overlay can't be hidden from capture (§10.1). */
export function StealthBanner() {
  const stealth = useSession((s) => s.stealth);
  if (!stealth || (stealth.supported && stealth.protected)) return null;
  const reason = !stealth.supported
    ? `Windows build ${stealth.windowsBuild} can't hide windows from screen share (needs 19041 or newer).`
    : 'Screen-share protection is off for this window.';
  return (
    <div role="alert" className="flex items-start gap-2 bg-red-600/90 px-3 py-1.5 text-[12px] text-white">
      <EyeOff className="mt-px size-3.5 shrink-0" />
      <div>
        <span className="font-semibold">Visible in share.</span> <span className="text-red-50/90">{reason}</span>
      </div>
    </div>
  );
}
