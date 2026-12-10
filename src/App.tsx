import { useCallback, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { AppShell } from './components/layout/AppShell';
import { TitleBar } from './components/layout/TitleBar';
import { VaultLockScreen } from './components/vault/VaultLockScreen';
import { applyTheme } from './lib/theme';
import { useSettingsStore } from './stores/settingsStore';
import { useVaultStore } from './stores/vaultStore';

/** Root application component routing between loading, vault lock screen, and authenticated shell. */
export default function App() {
  const { t, i18n } = useTranslation();
  const theme = useSettingsStore((state) => state.theme);
  const customThemes = useSettingsStore((state) => state.customThemes);
  const language = useSettingsStore((state) => state.language);

  const status = useVaultStore((state) => state.status);
  const error = useVaultStore((state) => state.error);
  const refreshStatus = useVaultStore((state) => state.refreshStatus);
  const loadVaultData = useVaultStore((state) => state.loadVaultData);

  const initializeVault = useCallback(
    (isCancelled?: () => boolean) => {
      return refreshStatus()
        .then((nextStatus) => {
          if (!isCancelled?.() && nextStatus.unlocked) {
            return loadVaultData();
          }
          return undefined;
        })
        .catch(() => {
          // Error state is stored in vaultStore.
        });
    },
    [refreshStatus, loadVaultData],
  );

  useEffect(() => {
    applyTheme(theme, customThemes);
  }, [theme, customThemes]);

  useEffect(() => {
    if (i18n.language !== language) {
      void i18n.changeLanguage(language);
    }
  }, [i18n, language]);

  useEffect(() => {
    let cancelled = false;
    void initializeVault(() => cancelled);

    return () => {
      cancelled = true;
    };
  }, [initializeVault]);

  if (status === null) {
    return (
      <div className="flex h-screen w-screen flex-col overflow-hidden bg-[var(--bg-primary)] text-[var(--text-primary)]">
        <TitleBar title={t('app.name')} locked />
        <main className="flex min-h-0 flex-1 items-center justify-center p-6">
          {error ? (
            <div
              role="alert"
              className="w-full max-w-md rounded-xl border border-red-500/30 bg-[var(--bg-secondary)] p-6 text-center shadow-lg"
            >
              <p className="text-sm text-red-400">{error}</p>
              <button
                type="button"
                onClick={() => void initializeVault()}
                className="mt-4 rounded-lg bg-[var(--accent)] px-4 py-2 text-xs font-semibold text-white hover:bg-[var(--accent-hover)] cursor-pointer"
              >
                {t('common.retry')}
              </button>
            </div>
          ) : (
            <p className="text-sm opacity-75">{t('vault.loading')}</p>
          )}
        </main>
      </div>
    );
  }

  if (!status.exists || !status.unlocked) {
    return (
      <div className="flex h-screen w-screen flex-col overflow-hidden bg-[var(--bg-primary)] text-[var(--text-primary)]">
        <TitleBar title={t('app.name')} locked />
        <div className="min-h-0 flex-1 overflow-auto">
          <VaultLockScreen />
        </div>
      </div>
    );
  }

  return <AppShell />;
}
