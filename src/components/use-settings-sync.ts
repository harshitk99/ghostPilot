'use client';
import { useEffect } from 'react';
import { subscribeSettings } from '@/lib/settings-store';
import { useSettings } from '@/stores/settings';

/** Load settings once and follow changes made in another window (settings -> overlay). */
export function useSettingsSync(): void {
  useEffect(() => {
    void useSettings.getState().load();
    return subscribeSettings((s) => useSettings.getState().hydrate(s));
  }, []);
}
