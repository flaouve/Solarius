import { useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  FolderSync,
  KeyRound,
  Lock,
  Server,
  Settings,
  Terminal,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useVaultStore } from '../../stores/vaultStore';
import { useWorkspaceStore } from '../../stores/workspaceStore';

export type NavSection = 'hosts' | 'keychain' | 'sftp' | 'settings' | 'terminal';

export interface SidebarProps {
  activeSection: NavSection;
  onSelectSection: (section: NavSection) => void;
}

/** Collapsible Termius-style left navigation sidebar with Lock action. */
export function Sidebar({ activeSection, onSelectSection }: SidebarProps) {
  const { t } = useTranslation();
  const [collapsed, setCollapsed] = useState(false);

  const tabsCount = useWorkspaceStore((state) => state.tabs.length);
  const closeAllTabs = useWorkspaceStore((state) => state.closeAllTabs);
  const lockVault = useVaultStore((state) => state.lockVault);

  async function handleLock() {
    try {
      await closeAllTabs();
      await lockVault();
    } catch {
      // Error state is stored in vaultStore and surfaced in AppShell.
    }
  }

  const navItems: Array<{
    id: NavSection;
    label: string;
    icon: typeof Server;
    badge?: number;
  }> = [
    { id: 'hosts', label: t('sidebar.hosts'), icon: Server },
    { id: 'keychain', label: t('sidebar.keychain'), icon: KeyRound },
    { id: 'sftp', label: t('sidebar.sftp'), icon: FolderSync },
    { id: 'settings', label: t('sidebar.settings'), icon: Settings },
    ...(tabsCount > 0
      ? [{ id: 'terminal' as const, label: t('sidebar.terminal'), icon: Terminal, badge: tabsCount }]
      : []),
  ];

  return (
    <aside
      aria-label="Primary navigation"
      className={`flex h-full shrink-0 flex-col border-r border-[var(--border-color)] bg-[var(--bg-secondary)] transition-all duration-150 ${
        collapsed ? 'w-16' : 'w-56'
      }`}
    >
      <div className="flex h-13 items-center justify-between border-b border-[var(--border-color)] px-3">
        {!collapsed && (
          <div className="flex items-center gap-2 min-w-0">
            <Terminal className="h-5 w-5 shrink-0 text-[var(--accent)]" aria-hidden="true" />
            <span className="font-semibold text-sm tracking-tight truncate">{t('app.name')}</span>
          </div>
        )}
        <button
          type="button"
          onClick={() => setCollapsed((prev) => !prev)}
          aria-label={collapsed ? t('sidebar.expand') : t('sidebar.collapse')}
          className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer mx-auto"
        >
          {collapsed ? (
            <ChevronRight className="h-4 w-4" aria-hidden="true" />
          ) : (
            <ChevronLeft className="h-4 w-4" aria-hidden="true" />
          )}
        </button>
      </div>

      <nav className="flex-1 space-y-1 p-2">
        {navItems.map((item) => {
          const Icon = item.icon;
          const active = activeSection === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectSection(item.id)}
              aria-current={active ? 'page' : undefined}
              title={collapsed ? item.label : undefined}
              className={`flex w-full items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors cursor-pointer ${
                active
                  ? 'bg-[var(--accent-muted)] text-[var(--accent)]'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
              } ${collapsed ? 'justify-center px-0' : ''}`}
            >
              <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
              {!collapsed && <span className="flex-1 text-left truncate">{item.label}</span>}
              {!collapsed && typeof item.badge === 'number' && (
                <span className="rounded-full bg-[var(--accent)] px-1.5 py-0.5 text-[10px] font-semibold text-white">
                  {item.badge}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      <div className="border-t border-[var(--border-color)] p-2">
        <button
          type="button"
          onClick={() => void handleLock()}
          title={collapsed ? t('sidebar.lock') : undefined}
          className={`flex w-full items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium text-[var(--text-secondary)] hover:bg-red-500/10 hover:text-red-400 transition-colors cursor-pointer ${
            collapsed ? 'justify-center px-0' : ''
          }`}
        >
          <Lock className="h-4 w-4 shrink-0" aria-hidden="true" />
          {!collapsed && <span className="truncate">{t('sidebar.lock')}</span>}
        </button>
      </div>
    </aside>
  );
}
