import { type FormEvent, useId, useState } from 'react';
import { Download, Palette, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { downloadThemeJson, validateCustomTheme } from '../../lib/themes/apply';
import { BUILT_IN_THEMES } from '../../lib/themes/presets';
import type {
  SolariusTheme,
  ThemeAppearance,
  UiColorTokens,
  XtermColorPalette,
} from '../../lib/themes/types';

export interface ThemeEditorModalProps {
  mode?: 'create' | 'edit';
  initialTheme?: SolariusTheme | null;
  onSave: (theme: SolariusTheme) => void;
  onClose: () => void;
}

const EDITABLE_UI_KEYS: ReadonlyArray<keyof UiColorTokens> = [
  'bgPrimary',
  'bgSecondary',
  'bgTertiary',
  'bgHover',
  'borderColor',
  'textPrimary',
  'textSecondary',
  'accent',
  'accentHover',
  'accentMuted',
  'titlebarBg',
  'sidebarBg',
  'terminalBg',
];

const EDITABLE_TERMINAL_KEYS: ReadonlyArray<
  'background' | 'foreground' | 'cursor' | 'selectionBackground'
> = ['background', 'foreground', 'cursor', 'selectionBackground'];

function toColorPickerValue(hex: string): string {
  return /^#[0-9a-fA-F]{6}/.test(hex) ? hex.slice(0, 7) : '#000000';
}

function generateCustomThemeId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `custom-${crypto.randomUUID()}`;
  }
  return `custom-${Date.now()}`;
}

/** Modal for creating or editing a custom Solarius UI + xterm.js theme. */
export function ThemeEditorModal({
  mode = 'create',
  initialTheme,
  onSave,
  onClose,
}: ThemeEditorModalProps) {
  const { t } = useTranslation();
  const isEditing = mode === 'edit' && Boolean(initialTheme);

  const basePreset = initialTheme ?? BUILT_IN_THEMES[0];

  const [createdId] = useState<string>(() => generateCustomThemeId());
  const [name, setName] = useState(
    isEditing ? basePreset.name : `${basePreset.name} Custom`,
  );
  const [appearance, setAppearance] = useState<ThemeAppearance>(basePreset.appearance);
  const [ui, setUi] = useState<UiColorTokens>(() => ({ ...basePreset.ui }));
  const [terminal, setTerminal] = useState<XtermColorPalette>(() => ({
    ...basePreset.terminal,
  }));
  const [error, setError] = useState<string | null>(null);

  const nameId = useId();
  const presetSelectId = useId();

  function handlePresetClone(presetId: string) {
    const preset = BUILT_IN_THEMES.find((item) => item.id === presetId);
    if (!preset) {
      return;
    }
    setAppearance(preset.appearance);
    setUi({ ...preset.ui });
    setTerminal({ ...preset.terminal });
    if (!isEditing) {
      setName(`${preset.name} Custom`);
    }
    setError(null);
  }

  function handleUiChange(key: keyof UiColorTokens, value: string) {
    setUi((prev) => ({ ...prev, [key]: value }));
  }

  function handleTerminalChange(
    key: 'background' | 'foreground' | 'cursor' | 'selectionBackground',
    value: string,
  ) {
    setTerminal((prev) => ({ ...prev, [key]: value }));
  }

  function validateCurrentTheme(): SolariusTheme | null {
    setError(null);
    const candidate: SolariusTheme = {
      id: isEditing && initialTheme ? initialTheme.id : createdId,
      name,
      appearance,
      isCustom: true,
      ui,
      terminal,
    };

    const result = validateCustomTheme(candidate);
    if (!result.ok) {
      setError(result.error);
      return null;
    }
    return result.theme;
  }

  function handleExportJson() {
    const validated = validateCurrentTheme();
    if (validated) {
      downloadThemeJson(validated);
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const validated = validateCurrentTheme();
    if (validated) {
      onSave(validated);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="theme-editor-title"
    >
      <div className="flex max-h-[90vh] w-full max-w-2xl flex-col rounded-xl border border-[var(--border-color)] bg-[var(--bg-secondary)] shadow-2xl">
        <div className="flex items-center justify-between border-b border-[var(--border-color)] px-5 py-4">
          <div className="flex items-center gap-2">
            <Palette className="h-4 w-4 text-[var(--accent)]" aria-hidden="true" />
            <h2 id="theme-editor-title" className="text-sm font-semibold">
              {isEditing
                ? t('settings.themeEditor.editTitle')
                : t('settings.themeEditor.createTitle')}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('common.close')}
            className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex-1 overflow-y-auto p-5 space-y-5" noValidate>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label htmlFor={nameId} className="block text-xs font-medium mb-1.5 opacity-90">
                {t('settings.themeEditor.nameLabel')}
              </label>
              <input
                id={nameId}
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t('settings.themeEditor.namePlaceholder')}
                className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 py-2 text-sm focus:border-[var(--accent)] focus:outline-none"
              />
            </div>

            {!isEditing && (
              <div>
                <label
                  htmlFor={presetSelectId}
                  className="block text-xs font-medium mb-1.5 opacity-90"
                >
                  {t('settings.themeEditor.basePresetLabel')}
                </label>
                <select
                  id={presetSelectId}
                  defaultValue={basePreset.id}
                  onChange={(e) => handlePresetClone(e.target.value)}
                  className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 py-2 text-sm focus:border-[var(--accent)] focus:outline-none"
                >
                  {BUILT_IN_THEMES.map((preset) => (
                    <option key={preset.id} value={preset.id}>
                      {preset.name}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>

          <div>
            <span className="block text-xs font-medium mb-2 opacity-90">
              {t('settings.themeEditor.appearanceLabel')}
            </span>
            <div className="flex gap-2 max-w-xs">
              {(['dark', 'light'] as ThemeAppearance[]).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setAppearance(mode)}
                  aria-pressed={appearance === mode}
                  className={`flex-1 rounded-lg border px-3 py-1.5 text-xs font-medium cursor-pointer transition-colors ${
                    appearance === mode
                      ? 'border-[var(--accent)] bg-[var(--accent-muted)] text-[var(--accent)]'
                      : 'border-[var(--border-color)] hover:bg-[var(--bg-hover)]'
                  }`}
                >
                  {mode === 'dark'
                    ? t('settings.appearance.themeDark')
                    : t('settings.appearance.themeLight')}
                </button>
              ))}
            </div>
          </div>

          <div>
            <h3 className="text-xs font-semibold mb-2">
              {t('settings.themeEditor.previewTitle')}
            </h3>
            <div
              className="rounded-lg border p-3 font-mono text-xs space-y-2"
              style={{
                backgroundColor: ui.bgPrimary,
                borderColor: ui.borderColor,
                color: ui.textPrimary,
              }}
            >
              <div className="flex items-center justify-between">
                <span style={{ color: ui.textSecondary }}>{name || 'Custom Theme'}</span>
                <span
                  className="rounded px-2 py-0.5 text-[11px] font-semibold"
                  style={{ backgroundColor: ui.accent, color: '#ffffff' }}
                >
                  Accent
                </span>
              </div>
              <div
                className="rounded p-2"
                style={{
                  backgroundColor: terminal.background,
                  color: terminal.foreground,
                }}
              >
                <span style={{ color: terminal.green }}>solarius@host</span>
                <span>:</span>
                <span style={{ color: terminal.blue }}>~</span>
                <span>$ ls -la </span>
                <span
                  className="inline-block w-2 h-3.5 align-middle"
                  style={{ backgroundColor: terminal.cursor }}
                />
              </div>
            </div>
          </div>

          <div>
            <h3 className="text-xs font-semibold mb-2.5">
              {t('settings.themeEditor.uiColorsTitle')}
            </h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {EDITABLE_UI_KEYS.map((key) => (
                <div key={key} className="flex items-center justify-between gap-2">
                  <span className="text-xs text-[var(--text-secondary)] truncate">
                    {t(`settings.themeEditor.tokens.${key}`)}
                  </span>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <input
                      type="color"
                      aria-label={t(`settings.themeEditor.tokens.${key}`)}
                      value={toColorPickerValue(ui[key])}
                      onChange={(e) => handleUiChange(key, e.target.value)}
                      className="h-7 w-7 rounded border border-[var(--border-color)] bg-transparent cursor-pointer"
                    />
                    <input
                      type="text"
                      value={ui[key]}
                      onChange={(e) => handleUiChange(key, e.target.value)}
                      className="w-24 rounded border border-[var(--border-color)] bg-[var(--bg-primary)] px-2 py-1 font-mono text-xs focus:border-[var(--accent)] focus:outline-none"
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div>
            <h3 className="text-xs font-semibold mb-2.5">
              {t('settings.themeEditor.terminalColorsTitle')}
            </h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {EDITABLE_TERMINAL_KEYS.map((key) => (
                <div key={key} className="flex items-center justify-between gap-2">
                  <span className="text-xs text-[var(--text-secondary)] truncate">
                    {t(`settings.themeEditor.tokens.${key}`)}
                  </span>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <input
                      type="color"
                      aria-label={t(`settings.themeEditor.tokens.${key}`)}
                      value={toColorPickerValue(terminal[key])}
                      onChange={(e) => handleTerminalChange(key, e.target.value)}
                      className="h-7 w-7 rounded border border-[var(--border-color)] bg-transparent cursor-pointer"
                    />
                    <input
                      type="text"
                      value={terminal[key]}
                      onChange={(e) => handleTerminalChange(key, e.target.value)}
                      className="w-24 rounded border border-[var(--border-color)] bg-[var(--bg-primary)] px-2 py-1 font-mono text-xs focus:border-[var(--accent)] focus:outline-none"
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>

          {error && (
            <div
              role="alert"
              className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400"
            >
              {error}
            </div>
          )}

          <div className="flex items-center justify-between gap-2 border-t border-[var(--border-color)] pt-4">
            <button
              type="button"
              onClick={handleExportJson}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 py-2 text-xs font-medium hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t('settings.themeEditor.exportJsonButton')}</span>
            </button>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-4 py-2 text-xs font-medium hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                className="rounded-lg bg-[var(--accent)] px-4 py-2 text-xs font-semibold text-white hover:bg-[var(--accent-hover)] cursor-pointer"
              >
                {t('settings.themeEditor.saveButton')}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
