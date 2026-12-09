'use client';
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
  { id: 'answers', label: 'Answers & feedback', icon: MessageSquareText, Comp: AnswersTab },
  { id: 'hotkeys', label: 'Hotkeys', icon: Keyboard, Comp: HotkeysTab },
  { id: 'privacy', label: 'Privacy', icon: Lock, Comp: PrivacyTab },
  { id: 'stealth', label: 'Stealth self-test', icon: ShieldCheck, Comp: StealthTab },
] as const;

export function SettingsView() {
  const tauri = useIsTauri();
  const loaded = useSettings((s) => s.loaded);
  useSettingsSync();
  useHotkeyErrorsSync();

  return (
    <main className="flex min-h-screen flex-col bg-zinc-950 text-zinc-100">
      <header className="flex items-center gap-3 border-b border-white/[0.08] px-6 py-4">
        {!tauri && (
          <Link href="/" className="rounded p-1 text-zinc-400 hover:bg-white/10 hover:text-zinc-100" aria-label="Back to overlay">
            <ArrowLeft className="size-4" />
          </Link>
        )}
        <h1 className="text-[15px] font-semibold tracking-tight">Settings</h1>
        {!loaded && <span className="text-[12px] text-zinc-500">Loading</span>}
      </header>
      <Tabs defaultValue="keys" orientation="vertical" className="flex-1 gap-6 px-6 py-5">
        <TabsList className="h-fit w-48 flex-col items-stretch bg-transparent p-0">
          {TABS.map(({ id, label, icon: Icon }) => (
            <TabsTrigger key={id} value={id} className="justify-start">
              <Icon />
              {label}
            </TabsTrigger>
          ))}
        </TabsList>
        {TABS.map(({ id, Comp }) => (
          <TabsContent key={id} value={id} className="max-w-2xl">
            <Comp />
          </TabsContent>
        ))}
      </Tabs>
    </main>
  );
}
