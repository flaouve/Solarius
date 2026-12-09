import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Moon, Sun, Terminal } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { applyTheme, type ThemeMode } from './lib/theme';
import type { SupportedLanguage } from './i18n';

const LANGUAGES: SupportedLanguage[] = ['en', 'tr'];

/** Metadata returned by the backend `app_info` IPC command. */
interface AppInfo {
  name: string;
  version: string;
  vault_path: string;
}

function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/** Root workspace scaffold component with language and theme controls. */
export default function App() {
  const { t, i18n } = useTranslation();
  const [theme, setTheme] = useState<ThemeMode>('dark');
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  useEffect(() => {
    if (!isTauriRuntime()) {
      return;
    }

    let cancelled = false;
    invoke<AppInfo>('app_info')
      .then((info) => {
        if (!cancelled) {
          setAppInfo(info);
        }
      })
      .catch(() => {
        // Keep the scaffold functional when IPC is unavailable.
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const nextTheme: ThemeMode = theme === 'dark' ? 'light' : 'dark';
  const currentLanguage = (i18n.resolvedLanguage ?? i18n.language) as SupportedLanguage;

  return (
    <main className="min-h-screen flex items-center justify-center p-6 bg-[var(--bg-primary)] text-[var(--text-primary)]">
      <section className="w-full max-w-lg rounded-xl border border-slate-500/20 bg-[var(--bg-secondary)] p-8 shadow-lg">
        <div className="flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <Terminal className="h-6 w-6 text-[var(--accent)]" aria-hidden="true" />
            <div>
              <h1 className="text-2xl font-semibold tracking-tight">{t('app.name')}</h1>
              <p className="text-sm opacity-80">{t('app.subtitle')}</p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <div className="flex rounded-lg border border-slate-500/25 overflow-hidden">
              {LANGUAGES.map((lang) => {
                const labelKey = lang === 'en' ? 'controls.languageEn' : 'controls.languageTr';
                const active = currentLanguage === lang;
                return (
                  <button
                    key={lang}
                    type="button"
                    onClick={() => void i18n.changeLanguage(lang)}
                    aria-pressed={active}
                    className={`px-2.5 py-1 text-xs font-medium cursor-pointer transition-colors ${
                      active
                        ? 'bg-[var(--accent)] text-slate-950'
                        : 'hover:bg-slate-500/15'
                    }`}
                  >
                    {t(labelKey)}
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              onClick={() => setTheme(nextTheme)}
              aria-label={t('controls.themeToggle', {
                mode: t(theme === 'dark' ? 'controls.themeDark' : 'controls.themeLight'),
              })}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-500/25 px-3 py-1.5 text-xs font-medium cursor-pointer hover:bg-slate-500/15 transition-colors"
            >
              {theme === 'dark' ? (
                <Sun className="h-4 w-4 text-[var(--accent)]" aria-hidden="true" />
              ) : (
                <Moon className="h-4 w-4 text-[var(--accent)]" aria-hidden="true" />
              )}
            </button>
          </div>
        </div>

        {appInfo && (
          <div className="mt-6 flex items-center justify-between gap-4 border-t border-slate-500/20 pt-4 text-xs opacity-70">
            <span>v{appInfo.version}</span>
            <span className="truncate" title={appInfo.vault_path}>
              {appInfo.vault_path}
            </span>
          </div>
        )}
      </section>
    </main>
  );
}
