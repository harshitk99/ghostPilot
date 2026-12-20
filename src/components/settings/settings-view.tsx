'use client';
import { useState } from 'react';
import Link from 'next/link';
import { ArrowLeft, AudioLines, Keyboard, KeyRound, Lock, MessageSquareText, ShieldCheck } from 'lucide-react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useIsTauri } from '@/components/use-is-tauri';
import { useSettingsSync } from '@/components/use-settings-sync';
import { ApiKeysTab } from '@/components/settings/api-keys-tab';
import { AudioTab } from '@/components/settings/audio-tab';
import { AnswersTab } from '@/components/settings/answers-tab';
import { HotkeysTab } from '@/components/settings/hotkeys-tab';
import { PrivacyTab } from '@/components/settings/privacy-tab';
import { StealthTab } from '@/components/settings/stealth-tab';
import { useSettings } from '@/stores/settings';
import { useHotkeyErrorsSync } from '@/lib/hotkeys';

const TABS = [
  { id: 'keys', label: 'API keys', icon: KeyRound, Comp: ApiKeysTab },
  { id: 'audio', label: 'Audio', icon: AudioLines, Comp: AudioTab },
  { id: 'answers', label: 'Answers', icon: MessageSquareText, Comp: AnswersTab },
  { id: 'hotkeys', label: 'Hotkeys', icon: Keyboard, Comp: HotkeysTab },
  { id: 'privacy', label: 'Privacy', icon: Lock, Comp: PrivacyTab },
  { id: 'stealth', label: 'Overlay & sharing', icon: ShieldCheck, Comp: StealthTab },
] as const;

export function SettingsView() {
  const tauri = useIsTauri();
  const [tab, setTab] = useState<string>('keys');
  const loaded = useSettings((s) => s.loaded);
  useSettingsSync();
  useHotkeyErrorsSync();

  return (
    <main className="h-screen bg-panel text-label">
      <Tabs value={tab} onValueChange={setTab} orientation="vertical" className="h-full gap-0">
        <div className="flex w-52 shrink-0 flex-col gap-3 border-r border-separator bg-sidebar p-3">
          <div className="flex h-7 items-center gap-1 px-2.5">
            {!tauri && (
              <Link href="/" className="-ml-1.5 rounded-md p-1.5 text-label-2 hover:bg-fill hover:text-label" aria-label="Back to overlay">
                <ArrowLeft className="size-4" />
              </Link>
            )}
            <span className="text-[13px] font-semibold">Settings</span>
            {!loaded && <span className="ml-auto text-[12px] text-label-3">Loading</span>}
          </div>
          <TabsList className="flex-col items-stretch bg-transparent p-0">
            {TABS.map(({ id, label, icon: Icon }) => (
              <TabsTrigger key={id} value={id} className="justify-start">
                <Icon />
                {label}
              </TabsTrigger>
            ))}
          </TabsList>
        </div>
        {TABS.map(({ id, label, Comp }) => (
          <TabsContent key={id} value={id} className="overflow-y-auto px-7 pb-8 pt-5">
            <div className="mx-auto flex max-w-2xl flex-col gap-5">
              <h1 className="text-[20px] font-semibold leading-tight tracking-[-0.01em]">{label}</h1>
              <Comp />
            </div>
          </TabsContent>
        ))}
      </Tabs>
    </main>
  );
}
