'use client';
import { Button } from '@/components/ui/button';
import { CommitInput, Row, Section } from '@/components/settings/field';
import { HOTKEY_ACTIONS, HOTKEY_LABELS, formatHotkey, isValidAccelerator, parseHotkey } from '@/lib/hotkeys';
import { DEFAULT_SETTINGS } from '@/shared/schemas';
import { useSettings } from '@/stores/settings';
import { useHotkeyStatus } from '@/stores/hotkeys';

export function HotkeysTab() {
  const hotkeys = useSettings((s) => s.settings.hotkeys);
  const update = useSettings((s) => s.update);
  const errors = useHotkeyStatus((s) => s.errors);

  return (
    <div className="flex flex-col gap-4">
      <Section
        description="Global shortcuts, active while the overlay is running. Type keys joined with +, like Ctrl+Shift+H. Changes apply right away."
      >
        {HOTKEY_ACTIONS.map((action) => (
          <Row
            key={action}
            label={HOTKEY_LABELS[action]}
            hint={
              errors[action] ? (
                <span className={action === 'panic' ? 'font-medium text-red-300' : 'text-amber-300'}>
                  Not registered: {errors[action]}
                </span>
              ) : (
                `Default ${formatHotkey(DEFAULT_SETTINGS.hotkeys[action])}`
              )
            }
          >
            <CommitInput
              className="w-44"
              aria-label={HOTKEY_LABELS[action]}
              value={formatHotkey(hotkeys[action])}
              validate={(typed) => {
                const v = parseHotkey(typed);
                if (!isValidAccelerator(v)) return 'Use keys joined with +';
                const clash = HOTKEY_ACTIONS.find(
                  (a) => a !== action && hotkeys[a].toLowerCase() === v.toLowerCase(),
                );
                return clash ? `Already used by "${HOTKEY_LABELS[clash]}"` : null;
              }}
              onCommit={(v) => void update({ hotkeys: { [action]: parseHotkey(v) } })}
            />
          </Row>
        ))}
      </Section>
      <div>
        <Button size="sm" variant="outline" onClick={() => void update({ hotkeys: DEFAULT_SETTINGS.hotkeys })}>
          Restore default hotkeys
        </Button>
      </div>
    </div>
  );
}
