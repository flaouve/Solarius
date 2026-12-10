import { useState } from 'react';
import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useVaultStore } from '../../stores/vaultStore';
import { HostList } from '../hosts/HostList';
import { KeychainView } from '../keychain/KeychainView';
import { SettingsView } from '../settings/SettingsView';
import { SftpBrowser } from '../sftp/SftpBrowser';
import { WorkspaceTabs } from '../terminal/WorkspaceTabs';
import { type NavSection, Sidebar } from './Sidebar';

/** Main authenticated application shell with persistent terminal and SFTP workspaces. */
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

        {activeSection === 'settings' && <SettingsView />}

        {/* Keep SFTP browser mounted in DOM across navigation so active SFTP sessions and transfers persist */}
        <section
          aria-label={t('sidebar.sftp')}
          className={activeSection === 'sftp' ? 'h-full w-full' : 'hidden'}
        >
          <div data-testid="sftp-browser-slot" className="h-full w-full">
            <SftpBrowser />
          </div>
        </section>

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
