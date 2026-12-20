'use client';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { CommitInput, Row, Section, SwitchRow } from '@/components/settings/field';
import { useSettings } from '@/stores/settings';
import type { ModelRef, ProviderId } from '@/shared/schemas';

const PROVIDER_NAMES: Record<ProviderId, string> = {
  groq: 'Groq',
  google: 'Google',
  anthropic: 'Anthropic',
  openai: 'OpenAI',
};

function ModelRow({
  label,
  hint,
  value,
  onChange,
}: {
  label: string;
  hint: string;
  value: ModelRef;
  onChange: (v: ModelRef) => void;
}) {
  return (
    <Row label={label} hint={hint}>
      <Select value={value.provider} onValueChange={(p) => onChange({ ...value, provider: p as ProviderId })}>
        <SelectTrigger className="w-32" aria-label={`${label} provider`}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {(Object.keys(PROVIDER_NAMES) as ProviderId[]).map((p) => (
            <SelectItem key={p} value={p}>
              {PROVIDER_NAMES[p]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <CommitInput
        className="w-56 font-mono text-[11.5px]"
        aria-label={`${label} model`}
        value={value.model}
        validate={(v) => (v ? null : 'Model is required')}
        onCommit={(model) => onChange({ ...value, model })}
      />
    </Row>
  );
}

export function AnswersTab() {
  const settings = useSettings((s) => s.settings);
  const update = useSettings((s) => s.update);
  const { features, llm, stt } = settings;

  return (
    <div className="flex flex-col gap-6">
      <Section title="Answers and feedback" description="Both can also be switched on or off from the overlay.">
        <SwitchRow
          id="f-answers"
          label="Answer suggestions"
          hint="Suggest what to say when someone asks you a question."
          checked={features.answerSuggestions}
          onChange={(v) => void update({ features: { answerSuggestions: v } })}
        />
        <SwitchRow
          id="f-feedback"
          label="Feedback on my answers"
          hint="Check your reply and suggest a better line."
          checked={features.feedback}
          onChange={(v) => void update({ features: { feedback: v } })}
        />
        <SwitchRow
          id="f-spec"
          label="Speculative start"
          hint="Start drafting an answer before the question ends. Faster, uses a few more tokens."
          checked={features.speculativeStart}
          onChange={(v) => void update({ features: { speculativeStart: v } })}
        />
      </Section>

      <Section title="Models">
        <ModelRow
          label="Live answers"
          hint="Used for suggestions and feedback during the call."
          value={llm.live}
          onChange={(live) => void update({ llm: { live } })}
        />
        <ModelRow
          label="Fallback"
          hint="Used when the live model does not start in time."
          value={llm.fallback}
          onChange={(fallback) => void update({ llm: { fallback } })}
        />
        <Row label="First word timeout" hint="Switch to the fallback model if no words arrive in this time (ms).">
          <CommitInput
            className="w-24 text-right tabular-nums"
            inputMode="numeric"
            aria-label="First word timeout in ms"
            value={String(llm.firstTokenTimeoutMs)}
            validate={(v) => (/^\d+$/.test(v) && Number(v) >= 300 && Number(v) <= 10000 ? null : '300 to 10000')}
            onCommit={(v) => void update({ llm: { firstTokenTimeoutMs: Number(v) } })}
          />
        </Row>
      </Section>

      <Section title="Speech to text">
        <Row label="Language" hint="Pick Hinglish if Hindi and English are mixed. Applies at the next Start.">
          <Select
            value={stt.language}
            onValueChange={(v) => void update({ stt: { language: v as typeof stt.language } })}
          >
            <SelectTrigger className="w-52" aria-label="Speech language">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="en-IN">English (India)</SelectItem>
              <SelectItem value="en-US">English (US)</SelectItem>
              <SelectItem value="multi">Hinglish / multilingual</SelectItem>
            </SelectContent>
          </Select>
        </Row>
        <Row label="Question window (ms)" hint="Speech inside one window is one question. Thinking starts before it ends.">
          <CommitInput
            className="w-24 text-right tabular-nums"
            inputMode="numeric"
            aria-label="Question window in ms"
            value={String(stt.questionWindowMs)}
            validate={(v) => (/^\d+$/.test(v) && Number(v) >= 2000 && Number(v) <= 15000 ? null : '2000 to 15000')}
            onCommit={(v) => void update({ stt: { questionWindowMs: Number(v) } })}
          />
        </Row>
      </Section>
    </div>
  );
}
