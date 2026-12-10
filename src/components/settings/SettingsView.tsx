import { type FormEvent, useId, useState } from 'react';
import {
  Download,
  FileArchive,
  KeyRound,
  Monitor,
  Moon,
  Shield,
  Sun,
  Terminal,
  Upload,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { formatIpcError } from '../../lib/ipc';
import type { SupportedLanguage } from '../../i18n';
import { useSettingsStore } from '../../stores/settingsStore';
import { useVaultStore } from '../../stores/vaultStore';
import { PortabilityModal, type PortabilityModalMode } from '../vault/PortabilityModal';
import { RecoveryKeyModal } from '../vault/RecoveryKeyModal';

/** Settings view for theme, language, terminal font/size, auto-lock, and FIDO2 enrollment. */
export function SettingsView() {
  const { t } = useTranslation();

  const theme = useSettingsStore((state) => state.theme);
  const language = useSettingsStore((state) => state.language);
  const fontFamily = useSettingsStore((state) => state.fontFamily);
  const fontSize = useSettingsStore((state) => state.fontSize);
  const autoLockMinutes = useSettingsStore((state) => state.autoLockMinutes);
  const setTheme = useSettingsStore((state) => state.setTheme);
  const setLanguage = useSettingsStore((state) => state.setLanguage);
  const setFontFamily = useSettingsStore((state) => state.setFontFamily);
  const setFontSize = useSettingsStore((state) => state.setFontSize);
  const setAutoLockMinutes = useSettingsStore((state) => state.setAutoLockMinutes);

  const status = useVaultStore((state) => state.status);
  const enrollFido2 = useVaultStore((state) => state.enrollFido2);

  const [fido2Label, setFido2Label] = useState('');
  const [enrolling, setEnrolling] = useState(false);
  const [enrollError, setEnrollError] = useState<string | null>(null);
  const [recoveryKey, setRecoveryKey] = useState<string | null>(null);
  const [portabilityMode, setPortabilityMode] = useState<PortabilityModalMode | null>(null);

  const fontFamilyId = useId();
  const fontSizeId = useId();
  const autoLockId = useId();
  const fido2LabelId = useId();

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

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <span className="block text-xs font-medium mb-2 opacity-90">
                {t('settings.appearance.theme')}
              </span>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setTheme('dark')}
                  aria-pressed={theme === 'dark'}
                  className={`flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-medium cursor-pointer transition-colors ${
                    theme === 'dark'
                      ? 'border-[var(--accent)] bg-[var(--accent-muted)] text-[var(--accent)]'
                      : 'border-[var(--border-color)] hover:bg-[var(--bg-hover)]'
                  }`}
                >
                  <Moon className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t('settings.appearance.themeDark')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setTheme('light')}
                  aria-pressed={theme === 'light'}
                  className={`flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-medium cursor-pointer transition-colors ${
                    theme === 'light'
                      ? 'border-[var(--accent)] bg-[var(--accent-muted)] text-[var(--accent)]'
                      : 'border-[var(--border-color)] hover:bg-[var(--bg-hover)]'
                  }`}
                >
                  <Sun className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t('settings.appearance.themeLight')}</span>
                </button>
              </div>
            </div>

            <div>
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
        </section>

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
    </div>
  );
}
