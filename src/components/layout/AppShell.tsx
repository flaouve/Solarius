import { useState } from 'react';
import { FolderSync, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useVaultStore } from '../../stores/vaultStore';
import { HostList } from '../hosts/HostList';
import { KeychainView } from '../keychain/KeychainView';
import { SettingsView } from '../settings/SettingsView';
import { WorkspaceTabs } from '../terminal/WorkspaceTabs';
import { type NavSection, Sidebar } from './Sidebar';

/** Main authenticated application shell with persistent terminal workspace container. */
export function AppShell() {
  const { t } = useTranslation();
  const [activeSection, setActiveSection] = useState<NavSection>('hosts');
  const vaultError = useVaultStore((state) => state.error);
  const clearError = useVaultStore((state) => state.clearError);
  const showGlobalErrorBanner =
    Boolean(vaultError) && activeSection !== 'hosts' && activeSection !== 'keychain';

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-[var(--bg-primary)] text-[var(--text-primary)]">
      <Sidebar activeSection={activeSection} onSelectSection={setActiveSection} />

      <main className="relative flex flex-1 min-w-0 h-full flex-col overflow-hidden">
        {showGlobalErrorBanner && vaultError && (
          <div
            role="alert"
            className="mx-6 mt-4 flex items-center justify-between gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400"
          >
            <span>{vaultError}</span>
            <button
              type="button"
              onClick={clearError}
              aria-label={t('common.close')}
              className="rounded p-0.5 hover:bg-red-500/20 cursor-pointer"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        )}
        {activeSection === 'hosts' && (
          <HostList onOpenTerminal={() => setActiveSection('terminal')} />
        )}

        {activeSection === 'keychain' && <KeychainView />}

        {activeSection === 'sftp' && (
          <div className="flex h-full flex-col items-center justify-center p-8 text-center">
            <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-[var(--accent-muted)] text-[var(--accent)]">
              <FolderSync className="h-6 w-6" aria-hidden="true" />
            </div>
            <h1 className="text-xl font-semibold tracking-tight">{t('sftp.title')}</h1>
            <p className="mt-1 text-sm text-[var(--text-secondary)]">{t('sftp.subtitle')}</p>
            <p className="mt-3 rounded-lg border border-[var(--border-color)] bg-[var(--bg-secondary)] px-4 py-2 text-xs text-[var(--text-secondary)]">
              {t('sftp.phase5Note')}
            </p>
          </div>
        )}

        {activeSection === 'settings' && <SettingsView />}

        {/* Keep terminal workspace mounted in DOM across navigation so SSH sessions and xterm buffers persist */}
        <section
          aria-label={t('sidebar.terminal')}
          className={activeSection === 'terminal' ? 'h-full w-full' : 'hidden'}
        >
          <div data-testid="terminal-workspace-slot" className="h-full w-full">
            <WorkspaceTabs />
          </div>
        </section>
      </main>
    </div>
  );
}
