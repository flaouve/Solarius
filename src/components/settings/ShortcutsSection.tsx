import { useEffect, useState } from 'react';
import { Keyboard, RotateCcw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  eventToShortcutString,
  SHORTCUT_ACTIONS,
  type ShortcutAction,
} from '../../lib/keybindings';
import { useSettingsStore } from '../../stores/settingsStore';

/** Interactive keyboard shortcuts configuration section with key-combo recorder and reset. */
export function ShortcutsSection() {
  const { t } = useTranslation();
  const keybindings = useSettingsStore((state) => state.keybindings);
  const setKeybinding = useSettingsStore((state) => state.setKeybinding);
  const resetKeybindings = useSettingsStore((state) => state.resetKeybindings);

  const [recordingAction, setRecordingAction] = useState<ShortcutAction | null>(null);

  useEffect(() => {
    if (!recordingAction) {
      return;
    }

    const handleCaptureKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();

      if (e.key === 'Escape') {
        setRecordingAction(null);
        return;
      }

      const combo = eventToShortcutString(e);
      if (combo) {
        setKeybinding(recordingAction, combo);
        setRecordingAction(null);
      }
    };

    window.addEventListener('keydown', handleCaptureKeyDown, { capture: true });
    return () => {
      window.removeEventListener('keydown', handleCaptureKeyDown, { capture: true });
    };
  }, [recordingAction, setKeybinding]);

  return (
    <section className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-secondary)] p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Keyboard className="h-4 w-4 text-[var(--accent)]" aria-hidden="true" />
          <h2 className="text-sm font-semibold">{t('settings.shortcuts.title')}</h2>
        </div>

        <button
          type="button"
          onClick={() => {
            setRecordingAction(null);
            resetKeybindings();
          }}
          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-2.5 py-1.5 text-xs font-medium hover:bg-[var(--bg-hover)] cursor-pointer transition-colors"
        >
          <RotateCcw className="h-3.5 w-3.5 text-[var(--accent)]" aria-hidden="true" />
          <span>{t('settings.shortcuts.resetButton')}</span>
        </button>
      </div>

      <p className="text-xs text-[var(--text-secondary)]">{t('settings.shortcuts.subtitle')}</p>

      <div className="divide-y divide-[var(--border-color)] rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)]">
        {SHORTCUT_ACTIONS.map((action) => {
          const isRecording = recordingAction === action;
          const label = t(`settings.shortcuts.actions.${action}`);
          const displayCombo = isRecording
            ? t('settings.shortcuts.pressKeys')
            : keybindings[action];

          return (
            <div
              key={action}
              className="flex items-center justify-between gap-4 px-3.5 py-2.5"
            >
              <span className="text-xs font-medium">{label}</span>
              <button
                type="button"
                data-shortcut-recorder={isRecording ? 'true' : undefined}
                aria-label={`${label}: ${displayCombo}`}
                aria-pressed={isRecording}
                onClick={() => setRecordingAction(isRecording ? null : action)}
                className={`min-w-[130px] rounded-md border px-2.5 py-1 text-center font-mono text-xs transition-colors cursor-pointer ${
                  isRecording
                    ? 'border-[var(--accent)] bg-[var(--accent-muted)] text-[var(--accent)] animate-pulse'
                    : 'border-[var(--border-color)] bg-[var(--bg-secondary)] hover:bg-[var(--bg-hover)]'
                }`}
              >
                {displayCombo}
              </button>
            </div>
          );
        })}
      </div>
    </section>
  );
}
