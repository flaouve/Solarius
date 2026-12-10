import { useCallback, useEffect, useState } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import {
  FolderSync,
  KeyRound,
  Lock,
  PanelLeftClose,
  PanelLeftOpen,
  Server,
  Settings,
  Terminal,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { NavSection } from './Sidebar';

export interface TitleBarProps {
  title: string;
  activeSection?: NavSection;
  sidebarOpen?: boolean;
  onToggleSidebar?: () => void;
  onNewLocalTerminal?: () => void;
  onNavigate?: (section: NavSection) => void;
  onLockVault?: () => void;
  locked?: boolean;
}

function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/** Frameless 38px Solarius-native titlebar with drag region, quick actions, and flat window controls. */
export function TitleBar({
  title,
  activeSection,
  sidebarOpen = true,
  onToggleSidebar,
  onNewLocalTerminal,
  onNavigate,
  onLockVault,
  locked = false,
}: TitleBarProps) {
  const { t } = useTranslation();
  const [isMaximized, setIsMaximized] = useState(false);

  useEffect(() => {
    if (!isTauriRuntime()) {
      return;
    }

    let cancelled = false;
    let unlisten: (() => void) | undefined;

    const appWindow = getCurrentWindow();

    const syncMaximized = async () => {
      try {
        const maximized = await appWindow.isMaximized();
        if (!cancelled) {
          setIsMaximized(maximized);
        }
      } catch {
        // Ignore window state query errors in partial/headless environments.
      }
    };

    void syncMaximized();

    void appWindow
      .onResized(() => {
        void syncMaximized();
      })
      .then((dispose) => {
        if (cancelled) {
          dispose();
        } else {
          unlisten = dispose;
        }
      })
      .catch(() => {
        // Ignore listener registration errors outside full Tauri runtime.
      });

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  const handleMinimize = useCallback(async () => {
    if (!isTauriRuntime()) {
      return;
    }
    try {
      await getCurrentWindow().minimize();
    } catch {
      // Safe no-op if window minimize fails.
    }
  }, []);

  const handleToggleMaximize = useCallback(async () => {
    if (!isTauriRuntime()) {
      return;
    }
    try {
      const appWindow = getCurrentWindow();
      await appWindow.toggleMaximize();
      setIsMaximized(await appWindow.isMaximized());
    } catch {
      // Safe no-op if window maximize toggle fails.
    }
  }, []);

  const handleClose = useCallback(async () => {
    if (!isTauriRuntime()) {
      return;
    }
    try {
      await getCurrentWindow().close();
    } catch {
      // Safe no-op if window close fails.
    }
  }, []);

  const quickNavItems: Array<{
    section: NavSection;
    label: string;
    icon: typeof Server;
  }> = [
    { section: 'terminal', label: t('sidebar.terminal', { defaultValue: 'Terminal' }), icon: Terminal },
    { section: 'hosts', label: t('sidebar.hosts', { defaultValue: 'Hosts' }), icon: Server },
    { section: 'keychain', label: t('sidebar.keychain', { defaultValue: 'Keychain' }), icon: KeyRound },
    { section: 'sftp', label: t('sidebar.sftp', { defaultValue: 'SFTP' }), icon: FolderSync },
    { section: 'settings', label: t('sidebar.settings', { defaultValue: 'Settings' }), icon: Settings },
  ];

  return (
    <header
      data-tauri-drag-region
      className="flex h-[38px] min-h-[38px] w-full shrink-0 select-none items-center justify-between border-b border-[var(--border-color)] bg-[var(--titlebar-bg)] text-[var(--text-primary)]"
    >
      {/* Left quick actions */}
      <div className="flex h-full items-center gap-1 pl-2">
        {locked ? (
          <div
            data-tauri-drag-region
            className="flex items-center gap-1.5 px-1.5 text-xs font-medium text-[var(--text-secondary)]"
          >
            <Terminal className="h-3.5 w-3.5 text-[var(--accent)]" aria-hidden="true" />
          </div>
        ) : (
          <>
            <button
              type="button"
              onClick={onToggleSidebar}
              aria-label={
                sidebarOpen
                  ? t('sidebar.collapse', { defaultValue: 'Collapse sidebar' })
                  : t('sidebar.expand', { defaultValue: 'Expand sidebar' })
              }
              aria-expanded={sidebarOpen}
              title={
                sidebarOpen
                  ? t('sidebar.collapse', { defaultValue: 'Collapse sidebar' })
                  : t('sidebar.expand', { defaultValue: 'Expand sidebar' })
              }
              className="flex h-7 w-7 items-center justify-center rounded text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              {sidebarOpen ? (
                <PanelLeftClose className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <PanelLeftOpen className="h-3.5 w-3.5" aria-hidden="true" />
              )}
            </button>

            <button
              type="button"
              onClick={onNewLocalTerminal}
              aria-label={t('titlebar.newLocalTerminal', { defaultValue: 'New local terminal' })}
              title={t('titlebar.newLocalTerminal', { defaultValue: 'New local terminal' })}
              className="flex h-7 w-7 items-center justify-center rounded text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <Terminal className="h-3.5 w-3.5" aria-hidden="true" />
            </button>

            <span className="mx-1 h-4 w-px bg-[var(--border-color)]" aria-hidden="true" />

            <nav aria-label={t('titlebar.quickNav', { defaultValue: 'Quick navigation' })} className="flex items-center gap-0.5">
              {quickNavItems.map(({ section, label, icon: Icon }) => {
                const isActive = activeSection === section;
                return (
                  <button
                    key={section}
                    type="button"
                    onClick={() => onNavigate?.(section)}
                    aria-label={label}
                    aria-current={isActive ? 'page' : undefined}
                    title={label}
                    className={`flex h-7 w-7 items-center justify-center rounded transition-colors cursor-pointer ${
                      isActive
                        ? 'bg-[var(--accent-muted)] text-[var(--accent)]'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                );
              })}
            </nav>
          </>
        )}
      </div>

      {/* Center drag region & window title */}
      <div
        data-testid="titlebar-drag-region"
        data-tauri-drag-region
        className="flex h-full min-w-0 flex-1 items-center justify-center px-4"
      >
        <span
          data-tauri-drag-region
          className="truncate text-xs font-medium tracking-wide text-[var(--text-secondary)]"
        >
          {title}
        </span>
      </div>

      {/* Right actions & flat Solarius window controls */}
      <div className="flex h-full items-center">
        {!locked && (
          <>
            <button
              type="button"
              onClick={onLockVault}
              aria-label={t('sidebar.lock', { defaultValue: 'Lock Vault' })}
              title={t('sidebar.lock', { defaultValue: 'Lock Vault' })}
              className="mr-1.5 flex h-7 w-7 items-center justify-center rounded text-[var(--text-secondary)] transition-colors hover:bg-red-500/15 hover:text-red-400 cursor-pointer"
            >
              <Lock className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            <span className="mr-0.5 h-4 w-px bg-[var(--border-color)]" aria-hidden="true" />
          </>
        )}

        <div className="flex h-full items-stretch">
          <button
            type="button"
            onClick={() => void handleMinimize()}
            aria-label={t('titlebar.minimize', { defaultValue: 'Minimize' })}
            title={t('titlebar.minimize', { defaultValue: 'Minimize' })}
            className="flex h-full w-11 items-center justify-center text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
              <line x1="1.5" y1="5" x2="8.5" y2="5" stroke="currentColor" strokeWidth="1.25" />
            </svg>
          </button>

          <button
            type="button"
            onClick={() => void handleToggleMaximize()}
            aria-label={
              isMaximized
                ? t('titlebar.unmaximize', { defaultValue: 'Unmaximize' })
                : t('titlebar.maximize', { defaultValue: 'Maximize' })
            }
            title={
              isMaximized
                ? t('titlebar.unmaximize', { defaultValue: 'Unmaximize' })
                : t('titlebar.maximize', { defaultValue: 'Maximize' })
            }
            className="flex h-full w-11 items-center justify-center text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            {isMaximized ? (
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
                <path
                  d="M3.25 1.75h5v5M1.75 3.25h5v5h-5z"
                  stroke="currentColor"
                  strokeWidth="1.2"
                />
              </svg>
            ) : (
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
                <rect
                  x="1.75"
                  y="1.75"
                  width="6.5"
                  height="6.5"
                  stroke="currentColor"
                  strokeWidth="1.2"
                />
              </svg>
            )}
          </button>

          <button
            type="button"
            onClick={() => void handleClose()}
            aria-label={t('titlebar.close', { defaultValue: 'Close' })}
            title={t('titlebar.close', { defaultValue: 'Close' })}
            className="flex h-full w-11 items-center justify-center text-[var(--text-secondary)] transition-colors hover:bg-red-500/85 hover:text-white cursor-pointer"
          >
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
              <path
                d="M2 2l6 6M8 2l-6 6"
                stroke="currentColor"
                strokeWidth="1.25"
              />
            </svg>
          </button>
        </div>
      </div>
    </header>
  );
}
