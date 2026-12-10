import { type ChangeEvent, type FormEvent, useId, useRef, useState } from 'react';
import {
  Download,
  FileArchive,
  KeyRound,
  Monitor,
  Pencil,
  Plus,
  Shield,
  Terminal,
  Trash2,
  Upload,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { formatIpcError } from '../../lib/ipc';
import { downloadThemeJson, resolveThemeById, validateCustomTheme } from '../../lib/themes/apply';
import { BUILT_IN_THEMES } from '../../lib/themes/presets';
import type { SolariusTheme } from '../../lib/themes/types';
import type { SupportedLanguage } from '../../i18n';
import { useSettingsStore } from '../../stores/settingsStore';
import { useVaultStore } from '../../stores/vaultStore';
import { PortabilityModal, type PortabilityModalMode } from '../vault/PortabilityModal';
import { RecoveryKeyModal } from '../vault/RecoveryKeyModal';
import { ShortcutsSection } from './ShortcutsSection';
import { ThemeEditorModal } from './ThemeEditorModal';

/** Settings view for theme, language, terminal font/size, auto-lock, and FIDO2 enrollment. */
export function SettingsView() {
  const { t } = useTranslation();

  const theme = useSettingsStore((state) => state.theme);
  const customThemes = useSettingsStore((state) => state.customThemes);
  const language = useSettingsStore((state) => state.language);
  const fontFamily = useSettingsStore((state) => state.fontFamily);
  const fontSize = useSettingsStore((state) => state.fontSize);
  const autoLockMinutes = useSettingsStore((state) => state.autoLockMinutes);
  const autoCloseOnExit = useSettingsStore((state) => state.autoCloseOnExit);
  const setTheme = useSettingsStore((state) => state.setTheme);
  const addCustomTheme = useSettingsStore((state) => state.addCustomTheme);
  const updateCustomTheme = useSettingsStore((state) => state.updateCustomTheme);
  const deleteCustomTheme = useSettingsStore((state) => state.deleteCustomTheme);
  const setLanguage = useSettingsStore((state) => state.setLanguage);
  const setFontFamily = useSettingsStore((state) => state.setFontFamily);
  const setFontSize = useSettingsStore((state) => state.setFontSize);
  const setAutoLockMinutes = useSettingsStore((state) => state.setAutoLockMinutes);
  const setAutoCloseOnExit = useSettingsStore((state) => state.setAutoCloseOnExit);

  const activeTheme = resolveThemeById(theme, customThemes);
  const allThemes: readonly SolariusTheme[] = [...BUILT_IN_THEMES, ...customThemes];

  const status = useVaultStore((state) => state.status);
  const enrollFido2 = useVaultStore((state) => state.enrollFido2);

  const [fido2Label, setFido2Label] = useState('');
  const [enrolling, setEnrolling] = useState(false);
  const [enrollError, setEnrollError] = useState<string | null>(null);
  const [recoveryKey, setRecoveryKey] = useState<string | null>(null);
  const [portabilityMode, setPortabilityMode] = useState<PortabilityModalMode | null>(null);
  const [themeEditorState, setThemeEditorState] = useState<{
    open: boolean;
    mode: 'create' | 'edit';
    initialTheme: SolariusTheme | null;
  }>({ open: false, mode: 'create', initialTheme: null });
  const [themeImportError, setThemeImportError] = useState<string | null>(null);
  const themeImportInputRef = useRef<HTMLInputElement | null>(null);

  const fontFamilyId = useId();
  const fontSizeId = useId();
  const autoCloseOnExitId = useId();
  const autoLockId = useId();
  const fido2LabelId = useId();

  async function handleImportThemeFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) {
      return;
    }

    setThemeImportError(null);
    let rawText: string;
    try {
      if (typeof file.text === 'function') {
        rawText = await file.text();
      } else {
        rawText = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result ?? ''));
          reader.onerror = () => reject(reader.error ?? new Error('Failed to read file'));
          reader.readAsText(file);
        });
      }
    } catch {
      setThemeImportError(t('settings.appearance.importThemeInvalidJson'));
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      setThemeImportError(t('settings.appearance.importThemeInvalidJson'));
      return;
    }

    const result = validateCustomTheme(parsed);
    if (!result.ok) {
      setThemeImportError(result.error);
      return;
    }

    addCustomTheme(result.theme);
  }

  async function handleEnrollFido2(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setEnrollError(null);

    const trimmed = fido2Label.trim();
    if (!trimmed) {
      setEnrollError(t('settings.security.fido2LabelRequired'));
      return;
    }

    setEnrolling(true);
    try {
      const key = await enrollFido2(trimmed);
      setFido2Label('');
      setRecoveryKey(key);
    } catch (err) {
      setEnrollError(formatIpcError(err));
    } finally {
      setEnrolling(false);
    }
  }

  return (
    <div className="flex h-full flex-col p-6 overflow-y-auto">
      <div className="mb-6">
        <h1 className="text-xl font-semibold tracking-tight">{t('settings.title')}</h1>
        <p className="text-xs text-[var(--text-secondary)] mt-0.5">{t('settings.subtitle')}</p>
      </div>

      <div className="max-w-2xl space-y-6">
        <section className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-secondary)] p-5 space-y-4">
          <div className="flex items-center gap-2">
            <Monitor className="h-4 w-4 text-[var(--accent)]" aria-hidden="true" />
            <h2 className="text-sm font-semibold">{t('settings.appearance.title')}</h2>
          </div>

          <div className="space-y-4">
            <div>
              <div className="flex flex-wrap items-center justify-between gap-2 mb-2.5">
                <span className="text-xs font-medium opacity-90">
                  {t('settings.appearance.theme')}
                </span>
                <div className="flex items-center gap-2">
                  <input
                    ref={themeImportInputRef}
                    type="file"
                    accept=".json,application/json"
                    aria-label={t('settings.appearance.importCustomTheme')}
                    onChange={(e) => void handleImportThemeFile(e)}
                    className="hidden"
                  />
                  <button
                    type="button"
                    onClick={() => themeImportInputRef.current?.click()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-2.5 py-1.5 text-xs font-medium hover:bg-[var(--bg-hover)] cursor-pointer transition-colors"
                  >
                    <Upload className="h-3.5 w-3.5 text-[var(--accent)]" aria-hidden="true" />
                    <span>{t('settings.appearance.importCustomTheme')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setThemeEditorState({ open: true, mode: 'create', initialTheme: activeTheme })
                    }
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-2.5 py-1.5 text-xs font-medium hover:bg-[var(--bg-hover)] cursor-pointer transition-colors"
                  >
                    <Plus className="h-3.5 w-3.5 text-[var(--accent)]" aria-hidden="true" />
                    <span>{t('settings.appearance.createCustomTheme')}</span>
                  </button>
                </div>
              </div>

              {themeImportError && (
                <div
                  role="alert"
                  className="mb-2.5 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400"
                >
                  {themeImportError}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
                {allThemes.map((item) => {
                  const isActive = activeTheme.id === item.id;
                  return (
                    <div
                      key={item.id}
                      className={`group relative flex flex-col rounded-lg border transition-colors ${
                        isActive
                          ? 'border-[var(--accent)] bg-[var(--accent-muted)]'
                          : 'border-[var(--border-color)] bg-[var(--bg-primary)] hover:bg-[var(--bg-hover)]'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => setTheme(item.id)}
                        aria-pressed={isActive}
                        className="flex flex-col items-start gap-2 p-2.5 text-left cursor-pointer w-full"
                      >
                        <div className="flex w-full items-center justify-between gap-2">
                          <span className="text-xs font-medium truncate">
                            {item.name}
                          </span>
                          <span className="shrink-0 rounded px-1.5 py-0.5 text-[10px] uppercase tracking-wide border border-[var(--border-color)] opacity-75">
                            {item.isCustom
                              ? t('settings.appearance.customBadge')
                              : item.appearance === 'dark'
                                ? t('settings.appearance.themeDark')
                                : t('settings.appearance.themeLight')}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5 w-full">
                          <span
                            className="h-4 w-4 rounded-sm border border-black/20"
                            style={{ backgroundColor: item.ui.bgPrimary }}
                            title="bgPrimary"
                          />
                          <span
                            className="h-4 w-4 rounded-sm border border-black/20"
                            style={{ backgroundColor: item.ui.sidebarBg }}
                            title="sidebarBg"
                          />
                          <span
                            className="h-4 w-4 rounded-sm border border-black/20"
                            style={{ backgroundColor: item.ui.accent }}
                            title="accent"
                          />
                          <span
                            className="h-4 w-4 rounded-sm border border-black/20"
                            style={{ backgroundColor: item.terminal.background }}
                            title="terminal.background"
                          />
                          <span
                            className="h-4 w-4 rounded-sm border border-black/20"
                            style={{ backgroundColor: item.terminal.foreground }}
                            title="terminal.foreground"
                          />
                        </div>
                      </button>

                      {item.isCustom && (
                        <div className="flex items-center justify-end gap-1 border-t border-[var(--border-color)] px-2 py-1">
                          <button
                            type="button"
                            onClick={() => downloadThemeJson(item)}
                            aria-label={t('settings.appearance.exportCustomTheme')}
                            title={t('settings.appearance.exportCustomTheme')}
                            className="rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                          >
                            <Download className="h-3 w-3" aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              setThemeEditorState({ open: true, mode: 'edit', initialTheme: item })
                            }
                            aria-label={t('settings.appearance.editCustomTheme')}
                            className="rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                          >
                            <Pencil className="h-3 w-3" aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            onClick={() => deleteCustomTheme(item.id)}
                            aria-label={t('settings.appearance.deleteCustomTheme')}
                            className="rounded p-1 text-[var(--text-secondary)] hover:bg-red-500/15 hover:text-red-400 cursor-pointer"
                          >
                            <Trash2 className="h-3 w-3" aria-hidden="true" />
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="max-w-xs">
              <span className="block text-xs font-medium mb-2 opacity-90">
                {t('settings.appearance.language')}
              </span>
              <div className="flex gap-2">
                {(['en', 'tr'] as SupportedLanguage[]).map((lang) => (
                  <button
                    key={lang}
                    type="button"
                    onClick={() => setLanguage(lang)}
                    aria-pressed={language === lang}
                    className={`flex-1 rounded-lg border px-3 py-2 text-xs font-medium cursor-pointer transition-colors ${
                      language === lang
                        ? 'border-[var(--accent)] bg-[var(--accent-muted)] text-[var(--accent)]'
                        : 'border-[var(--border-color)] hover:bg-[var(--bg-hover)]'
                    }`}
                  >
                    {lang === 'en'
                      ? t('settings.appearance.languageEn')
                      : t('settings.appearance.languageTr')}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </section>

        <section className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-secondary)] p-5 space-y-4">
          <div className="flex items-center gap-2">
            <Terminal className="h-4 w-4 text-[var(--accent)]" aria-hidden="true" />
            <h2 className="text-sm font-semibold">{t('settings.terminal.title')}</h2>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="sm:col-span-2">
              <label htmlFor={fontFamilyId} className="block text-xs font-medium mb-1.5 opacity-90">
                {t('settings.terminal.fontFamily')}
              </label>
              <input
                id={fontFamilyId}
                type="text"
                value={fontFamily}
                onChange={(e) => setFontFamily(e.target.value)}
                className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 py-2 font-mono text-xs focus:border-[var(--accent)] focus:outline-none"
              />
            </div>

            <div>
              <label htmlFor={fontSizeId} className="block text-xs font-medium mb-1.5 opacity-90">
                {t('settings.terminal.fontSize')}
              </label>
              <input
                id={fontSizeId}
                type="number"
                min={10}
                max={28}
                value={fontSize}
                onChange={(e) => {
                  const next = Number.parseInt(e.target.value, 10);
                  if (Number.isFinite(next)) {
                    setFontSize(next);
                  }
                }}
                className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 py-2 font-mono text-sm focus:border-[var(--accent)] focus:outline-none"
              />
            </div>
          </div>

          <div className="flex items-start justify-between gap-4 border-t border-[var(--border-color)] pt-4">
            <div>
              <label htmlFor={autoCloseOnExitId} className="block text-xs font-medium opacity-90">
                {t('settings.terminal.autoCloseOnExit')}
              </label>
              <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                {t('settings.terminal.autoCloseOnExitHint')}
              </p>
            </div>
            <input
              id={autoCloseOnExitId}
              type="checkbox"
              checked={autoCloseOnExit}
              onChange={(e) => setAutoCloseOnExit(e.target.checked)}
              className="mt-0.5 h-4 w-4 shrink-0 rounded border-[var(--border-color)] accent-[var(--accent)] cursor-pointer"
            />
          </div>
        </section>

        <ShortcutsSection />

        <section className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-secondary)] p-5 space-y-5">
          <div className="flex items-center gap-2">
            <Shield className="h-4 w-4 text-[var(--accent)]" aria-hidden="true" />
            <h2 className="text-sm font-semibold">{t('settings.security.title')}</h2>
          </div>

          <div className="max-w-xs">
            <label htmlFor={autoLockId} className="block text-xs font-medium mb-1.5 opacity-90">
              {t('settings.security.autoLockMinutes')}
            </label>
            <input
              id={autoLockId}
              type="number"
              min={0}
              value={autoLockMinutes}
              onChange={(e) => {
                const next = Number.parseInt(e.target.value, 10);
                if (Number.isFinite(next)) {
                  setAutoLockMinutes(next);
                }
              }}
              className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 py-2 font-mono text-sm focus:border-[var(--accent)] focus:outline-none"
            />
            <p className="mt-1 text-[11px] text-[var(--text-secondary)]">
              {t('settings.security.autoLockHint')}
            </p>
          </div>

          <div className="border-t border-[var(--border-color)] pt-4 space-y-3">
            <div>
              <h3 className="text-xs font-semibold">{t('settings.security.fido2Title')}</h3>
              <p className="text-xs text-[var(--text-secondary)] mt-0.5">
                {t('settings.security.fido2Description')}
              </p>
            </div>

            {status && status.fido2_keys.length > 0 ? (
              <div className="space-y-1.5">
                <p className="text-xs font-medium opacity-80">
                  {t('settings.security.fido2EnrolledKeys')}
                </p>
                <div className="flex flex-wrap gap-2">
                  {status.fido2_keys.map((key) => (
                    <span
                      key={key.id}
                      className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-color)] bg-[var(--bg-primary)] px-2.5 py-1 text-xs"
                    >
                      <KeyRound className="h-3.5 w-3.5 text-[var(--accent)]" aria-hidden="true" />
                      <span>{key.label}</span>
                    </span>
                  ))}
                </div>
              </div>
            ) : (
              <p className="text-xs text-[var(--text-secondary)]">
                {t('settings.security.fido2NoKeys')}
              </p>
            )}

            <form onSubmit={handleEnrollFido2} className="flex flex-wrap items-end gap-2" noValidate>
              <div className="flex-1 min-w-[200px]">
                <label htmlFor={fido2LabelId} className="block text-xs font-medium mb-1 opacity-90">
                  {t('settings.security.fido2Label')}
                </label>
                <input
                  id={fido2LabelId}
                  type="text"
                  value={fido2Label}
                  onChange={(e) => setFido2Label(e.target.value)}
                  placeholder={t('settings.security.fido2LabelPlaceholder')}
                  disabled={enrolling}
                  className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 py-2 text-sm focus:border-[var(--accent)] focus:outline-none"
                />
              </div>
              <button
                type="submit"
                disabled={enrolling}
                className="rounded-lg bg-[var(--accent)] px-4 py-2 text-xs font-semibold text-white hover:bg-[var(--accent-hover)] disabled:opacity-50 cursor-pointer"
              >
                {enrolling
                  ? t('settings.security.fido2Enrolling')
                  : t('settings.security.fido2EnrollButton')}
              </button>
            </form>

            {enrollError && (
              <div
                role="alert"
                className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400"
              >
                {enrollError}
              </div>
            )}
          </div>
        </section>

        <section className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-secondary)] p-5 space-y-4">
          <div className="flex items-center gap-2">
            <FileArchive className="h-4 w-4 text-[var(--accent)]" aria-hidden="true" />
            <h2 className="text-sm font-semibold">{t('settings.portability.title')}</h2>
          </div>

          <p className="text-xs text-[var(--text-secondary)]">
            {t('settings.portability.description')}
          </p>

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => setPortabilityMode('export')}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-4 py-2 text-xs font-semibold text-white hover:bg-[var(--accent-hover)] cursor-pointer"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t('settings.portability.exportButton')}</span>
            </button>
            <button
              type="button"
              onClick={() => setPortabilityMode('import')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-4 py-2 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              <Upload className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t('settings.portability.importButton')}</span>
            </button>
          </div>
        </section>
      </div>

      {recoveryKey && (
        <RecoveryKeyModal
          recoveryKey={recoveryKey}
          onClose={() => setRecoveryKey(null)}
        />
      )}

      {portabilityMode && (
        <PortabilityModal
          key={portabilityMode}
          initialMode={portabilityMode}
          onClose={() => setPortabilityMode(null)}
        />
      )}

      {themeEditorState.open && (
        <ThemeEditorModal
          mode={themeEditorState.mode}
          initialTheme={themeEditorState.initialTheme}
          onSave={(savedTheme) => {
            if (themeEditorState.mode === 'edit') {
              updateCustomTheme(savedTheme);
              setTheme(savedTheme.id);
            } else {
              addCustomTheme(savedTheme);
            }
            setThemeEditorState({ open: false, mode: 'create', initialTheme: null });
          }}
          onClose={() => setThemeEditorState({ open: false, mode: 'create', initialTheme: null })}
        />
      )}
    </div>
  );
}
