'use client';
import { useCallback, useEffect, useState } from 'react';
import { Check, Loader2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useIsTauri } from '@/components/use-is-tauri';
import { DesktopOnlyNote, Row, Section } from '@/components/settings/field';
import { native } from '@/lib/native';
import type { SecretProvider } from '@/shared/native';

export const PROVIDERS: { id: SecretProvider; name: string; hint: string }[] = [
  { id: 'deepgram', name: 'Deepgram', hint: 'Live speech-to-text for both sides of the call.' },
  { id: 'groq', name: 'Groq', hint: 'Fast live answers (default model).' },
  { id: 'google', name: 'Google Gemini', hint: 'Fallback answers and session summaries.' },
  { id: 'anthropic', name: 'Anthropic', hint: 'Optional model provider.' },
  { id: 'openai', name: 'OpenAI', hint: 'Optional model provider.' },
];

type Saved = Record<SecretProvider, boolean | null>;

function KeyRow({
  provider,
  saved,
  disabled,
  onChanged,
}: {
  provider: (typeof PROVIDERS)[number];
  saved: boolean | null;
  disabled: boolean;
  onChanged: () => void;
}) {
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const save = async () => {
    const v = value.trim();
    if (!v) return;
    setBusy(true);
    setMsg(null);
    try {
      await native.secretSet(provider.id, v);
      setValue('');
      setMsg({ kind: 'ok', text: 'Saved' });
      onChanged();
    } catch (err) {
      setMsg({ kind: 'err', text: err instanceof Error ? err.message : 'Could not save key' });
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    setBusy(true);
    setMsg(null);
    try {
      await native.secretDelete(provider.id);
      onChanged();
    } catch (err) {
      setMsg({ kind: 'err', text: err instanceof Error ? err.message : 'Could not remove key' });
    } finally {
      setBusy(false);
    }
  };

  const inputId = `key-${provider.id}`;
  return (
    <Row
      htmlFor={inputId}
      label={
        <span className="flex items-center gap-2">
          {provider.name}
          {saved === true && (
            <Badge variant="good">
              <Check /> Saved
            </Badge>
          )}
          {saved === false && <Badge variant="outline">Not set</Badge>}
        </span>
      }
      hint={
        msg ? <span className={msg.kind === 'err' ? 'text-red-300' : 'text-emerald-300'}>{msg.text}</span> : provider.hint
      }
    >
      <form
        className="flex items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <Input
          id={inputId}
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder={saved ? 'Replace key' : 'Paste API key'}
          className="w-56"
          value={value}
          disabled={disabled || busy}
          onChange={(e) => setValue(e.target.value)}
        />
        <Button type="submit" size="sm" variant="primary" disabled={disabled || busy || !value.trim()}>
          {busy ? <Loader2 className="animate-spin" /> : null}
          Save
        </Button>
        {saved && (
          <Button size="sm" variant="ghost" disabled={disabled || busy} onClick={() => void remove()}>
            Remove
          </Button>
        )}
      </form>
    </Row>
  );
}

/** API keys live in Windows Credential Manager (Rust keyring). We only show whether one is saved, never the key. */
export function ApiKeysTab() {
  const tauri = useIsTauri();
  const [saved, setSaved] = useState<Saved>({ deepgram: null, groq: null, google: null, anthropic: null, openai: null });

  const refresh = useCallback(async () => {
    if (!tauri) return;
    const entries = await Promise.all(
      PROVIDERS.map(async (p) => {
        try {
          return [p.id, await native.secretExists(p.id)] as const;
        } catch {
          return [p.id, null] as const;
        }
      }),
    );
    setSaved(Object.fromEntries(entries) as Saved);
  }, [tauri]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- async load of external state
    void refresh();
  }, [refresh]);

  return (
    <div className="flex flex-col gap-4">
      {!tauri && <DesktopOnlyNote />}
      <Section
        title="API keys"
        description="Stored in Windows Credential Manager, never in settings files. Keys are never shown again after saving."
      >
        {PROVIDERS.map((p) => (
          <KeyRow key={p.id} provider={p} saved={saved[p.id]} disabled={!tauri} onChanged={() => void refresh()} />
        ))}
      </Section>
    </div>
  );
}
