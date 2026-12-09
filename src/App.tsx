import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { AppShell } from './components/layout/AppShell';
import { VaultLockScreen } from './components/vault/VaultLockScreen';
import { applyTheme } from './lib/theme';
import { useSettingsStore } from './stores/settingsStore';
import { useVaultStore } from './stores/vaultStore';

/** Root application component routing between loading, vault lock screen, and authenticated shell. */
export default function App() {
  const { t, i18n } = useTranslation();
  const theme = useSettingsStore((state) => state.theme);
  const language = useSettingsStore((state) => state.language);

  const status = useVaultStore((state) => state.status);
  const refreshStatus = useVaultStore((state) => state.refreshStatus);
  const loadVaultData = useVaultStore((state) => state.loadVaultData);

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  useEffect(() => {
    if (i18n.language !== language) {
      void i18n.changeLanguage(language);
    }
  }, [i18n, language]);

  useEffect(() => {
    let cancelled = false;
    refreshStatus()
      .then((nextStatus) => {
        if (!cancelled && nextStatus.unlocked) {
          void loadVaultData();
        }
      })
      .catch(() => {
        // Error state is stored in vaultStore.
      });

    return () => {
      cancelled = true;
    };
  }, [refreshStatus, loadVaultData]);

  if (status === null) {
    return (
      <main className="min-h-screen flex items-center justify-center p-6 bg-[var(--bg-primary)] text-[var(--text-primary)]">
        <p className="text-sm opacity-75">{t('vault.loading')}</p>
      </main>
    );
  }

  if (!status.exists || !status.unlocked) {
    return <VaultLockScreen />;
  }

  return <AppShell />;
}
