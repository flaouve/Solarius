import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  executeShortcutAction,
  matchesShortcut,
  registerShortcutExecutor,
  type ShortcutAction,
} from '../../lib/keybindings';
import { useSettingsStore } from '../../stores/settingsStore';
import { useVaultStore } from '../../stores/vaultStore';
import { useWorkspaceStore } from '../../stores/workspaceStore';
import { HostList } from '../hosts/HostList';
import { KeychainView } from '../keychain/KeychainView';
import { SettingsView } from '../settings/SettingsView';
import { SftpBrowser } from '../sftp/SftpBrowser';
import { WorkspaceTabs } from '../terminal/WorkspaceTabs';
import { type NavSection, Sidebar } from './Sidebar';
import { TitleBar } from './TitleBar';

/** Main authenticated application shell with frameless TitleBar, Ashy sidebar, and full-bleed workspace. */
export function AppShell() {
  const { t } = useTranslation();
  const [activeSection, setActiveSection] = useState<NavSection>('terminal');
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [sftpInitialHostId, setSftpInitialHostId] = useState<string | undefined>(undefined);

  const vaultError = useVaultStore((state) => state.error);
  const clearError = useVaultStore((state) => state.clearError);
  const lockVault = useVaultStore((state) => state.lockVault);

  const tabs = useWorkspaceStore((state) => state.tabs);
  const activeTabId = useWorkspaceStore((state) => state.activeTabId);
  const openLocalTab = useWorkspaceStore((state) => state.openLocalTab);
  const closeAllTabs = useWorkspaceStore((state) => state.closeAllTabs);

  const showGlobalErrorBanner =
    Boolean(vaultError) && activeSection !== 'hosts' && activeSection !== 'keychain';

  const activeTab = tabs.find((tab) => tab.tabId === activeTabId) ?? tabs[0];
  const titlebarTitle =
    activeSection === 'terminal' && activeTab ? activeTab.title : t('app.name');

  function handleNewLocalTerminal() {
    openLocalTab(t('sidebar.localTerminal', { defaultValue: 'Local Terminal' }));
    setActiveSection('terminal');
  }

  useEffect(() => {
    const GLOBAL_ACTIONS: readonly ShortcutAction[] = [
      'newLocalTab',
      'closeActivePane',
      'splitHorizontal',
      'splitVertical',
      'nextTab',
      'prevTab',
      'toggleSidebar',
    ];

    const unregister = registerShortcutExecutor((action) => {
      const ws = useWorkspaceStore.getState();
      const activeTab = ws.tabs.find((tab) => tab.tabId === ws.activeTabId);

      switch (action) {
        case 'newLocalTab':
          ws.openLocalTab(t('sidebar.localTerminal', { defaultValue: 'Local Terminal' }));
          setActiveSection('terminal');
          break;
        case 'closeActivePane':
          if (activeTab) {
            void ws.closePane(activeTab.tabId, activeTab.activePaneId);
          }
          break;
        case 'splitHorizontal':
          if (activeTab) {
            ws.splitPane(activeTab.activePaneId, 'horizontal');
          }
          break;
        case 'splitVertical':
          if (activeTab) {
            ws.splitPane(activeTab.activePaneId, 'vertical');
          }
          break;
        case 'nextTab':
          ws.cycleTab(1);
          break;
        case 'prevTab':
          ws.cycleTab(-1);
          break;
        case 'toggleSidebar':
          setSidebarOpen((prev) => !prev);
          break;
        default:
          break;
      }
    });

    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) {
        return;
      }
      if (
        e.target instanceof Element &&
        (e.target.closest('.xterm') || e.target.closest('[data-shortcut-recorder="true"]'))
      ) {
        return;
      }

      const keybindings = useSettingsStore.getState().keybindings;
      for (const action of GLOBAL_ACTIONS) {
        if (matchesShortcut(e, keybindings[action])) {
          e.preventDefault();
          executeShortcutAction(action);
          return;
        }
      }
    };

    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => {
      window.removeEventListener('keydown', handleGlobalKeyDown);
      unregister();
    };
  }, [t]);

  async function handleLockVault() {
    try {
      await closeAllTabs();
      await lockVault();
    } catch {
      // Error state is stored in vaultStore and surfaced in AppShell.
    }
  }

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-[var(--bg-primary)] text-[var(--text-primary)]">
      <TitleBar
        title={titlebarTitle}
        activeSection={activeSection}
        sidebarOpen={sidebarOpen}
        onToggleSidebar={() => setSidebarOpen((prev) => !prev)}
        onNewLocalTerminal={handleNewLocalTerminal}
        onNavigate={setActiveSection}
        onLockVault={() => void handleLockVault()}
      />

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <Sidebar
          open={sidebarOpen}
          activeSection={activeSection}
          onSelectSection={setActiveSection}
          onOpenSftp={(hostId) => {
            setSftpInitialHostId(hostId);
            setActiveSection('sftp');
          }}
        />

        <main className="relative flex min-w-0 flex-1 flex-col overflow-hidden">
          {showGlobalErrorBanner && vaultError && (
            <div
              role="alert"
              className="relative z-20 mx-4 mt-3 flex items-center justify-between gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400"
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

          {activeSection !== 'terminal' && activeSection !== 'sftp' && (
            <div className="relative z-10 flex min-h-0 flex-1 flex-col overflow-hidden">
              {activeSection === 'hosts' && (
                <HostList onOpenTerminal={() => setActiveSection('terminal')} />
              )}

              {activeSection === 'keychain' && <KeychainView />}

              {activeSection === 'settings' && <SettingsView />}
            </div>
          )}

          {/* Keep SFTP browser mounted in DOM across navigation so active SFTP sessions and transfers persist */}
          <section
            aria-label={t('sidebar.sftp')}
            className={activeSection === 'sftp' ? 'relative z-10 h-full w-full flex-1 min-h-0' : 'hidden'}
          >
            <div data-testid="sftp-browser-slot" className="h-full w-full">
              <SftpBrowser initialHostId={sftpInitialHostId} />
            </div>
          </section>

          {/* Keep terminal workspace mounted in DOM with non-zero layout across navigation so SSH/PTY sessions and xterm buffers persist */}
          <section
            aria-label={t('sidebar.terminal')}
            className={
              activeSection === 'terminal'
                ? 'absolute inset-0 visible opacity-100 z-10'
                : 'absolute inset-0 invisible opacity-0 pointer-events-none z-0'
            }
          >
            <div data-testid="terminal-workspace-slot" className="h-full w-full">
              <WorkspaceTabs isWorkspaceVisible={activeSection === 'terminal'} />
            </div>
          </section>
        </main>
      </div>
    </div>
  );
}
