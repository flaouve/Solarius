import { Columns2, Plus, Rows2, SquareX, Terminal as TerminalIcon, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { type PaneStatus, type SplitLeaf, type SplitNode, useWorkspaceStore } from '../../stores/workspaceStore';
import { SplitPaneNode } from './SplitPaneNode';

function findPaneById(node: SplitNode, paneId: string): SplitLeaf | null {
  if (node.type === 'leaf') {
    return node.paneId === paneId ? node : null;
  }
  return findPaneById(node.first, paneId) ?? findPaneById(node.second, paneId);
}

function findPaneStatus(node: SplitNode, paneId: string): PaneStatus {
  return findPaneById(node, paneId)?.status ?? 'idle';
}

function statusDotClass(status: PaneStatus): string {
  switch (status) {
    case 'connected':
      return 'bg-emerald-400';
    case 'connecting':
      return 'bg-amber-400 animate-pulse';
    case 'error':
      return 'bg-red-400';
    case 'disconnected':
    case 'idle':
    default:
      return 'bg-slate-400';
  }
}

export interface WorkspaceTabsProps {
  isWorkspaceVisible?: boolean;
}

/** Multi-tab workspace bar and persistent split-pane terminal container. */
export function WorkspaceTabs({ isWorkspaceVisible = true }: WorkspaceTabsProps) {
  const { t } = useTranslation();
  const tabs = useWorkspaceStore((state) => state.tabs);
  const activeTabId = useWorkspaceStore((state) => state.activeTabId);
  const setActiveTab = useWorkspaceStore((state) => state.setActiveTab);
  const openLocalTab = useWorkspaceStore((state) => state.openLocalTab);
  const splitPane = useWorkspaceStore((state) => state.splitPane);
  const closePane = useWorkspaceStore((state) => state.closePane);
  const closeTab = useWorkspaceStore((state) => state.closeTab);

  if (tabs.length === 0) {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center bg-[var(--bg-primary)] p-8 text-center">
        <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-[var(--accent-muted)] text-[var(--accent)]">
          <TerminalIcon className="h-6 w-6" aria-hidden="true" />
        </div>
        <h1 className="text-lg font-semibold tracking-tight">{t('terminal.emptyTitle')}</h1>
        <p className="mt-1 max-w-sm text-sm text-[var(--text-secondary)]">
          {t('terminal.emptySubtitle')}
        </p>
        <button
          type="button"
          onClick={() => openLocalTab(t('sidebar.localTerminal', { defaultValue: 'Local Terminal' }))}
          className="mt-4 inline-flex items-center gap-2 rounded-lg bg-[var(--accent)] px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-[var(--accent-hover)] cursor-pointer"
        >
          <TerminalIcon className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{t('sidebar.localTerminal', { defaultValue: 'Local Terminal' })}</span>
        </button>
      </div>
    );
  }

  const activeTab = tabs.find((tab) => tab.tabId === activeTabId) ?? tabs[0];
  const hasMultiplePanes = activeTab.root.type === 'split';

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-[var(--bg-primary)]">
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-[var(--border-color)] bg-[var(--bg-secondary)] px-2">
        <div role="tablist" className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          {tabs.map((tab) => {
            const isSelected = tab.tabId === activeTab.tabId;
            const status = findPaneStatus(tab.root, tab.activePaneId);
            return (
              <div
                key={tab.tabId}
                className={`group flex max-w-[200px] shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-xs font-medium transition-colors ${
                  isSelected
                    ? 'bg-[var(--bg-primary)] text-[var(--text-primary)] shadow-sm'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                }`}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  onClick={() => setActiveTab(tab.tabId)}
                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 px-1 text-left"
                >
                  <span
                    aria-label={t(`terminal.status.${status}`)}
                    className={`h-2 w-2 shrink-0 rounded-full ${statusDotClass(status)}`}
                  />
                  <span className="truncate">{tab.title}</span>
                </button>
                <button
                  type="button"
                  aria-label={`${t('terminal.closeTab')} ${tab.title}`}
                  onClick={() => {
                    void closeTab(tab.tabId);
                  }}
                  className="ml-0.5 rounded p-0.5 text-[var(--text-secondary)] opacity-70 transition-opacity hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] group-hover:opacity-100 cursor-pointer"
                >
                  <X className="h-3 w-3" aria-hidden="true" />
                </button>
              </div>
            );
          })}
          <button
            type="button"
            title={t('titlebar.newLocalTerminal', { defaultValue: 'New local terminal' })}
            aria-label={t('titlebar.newLocalTerminal', { defaultValue: 'New local terminal' })}
            onClick={() => openLocalTab(t('sidebar.localTerminal', { defaultValue: 'Local Terminal' }))}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>

        <div className="ml-2 flex shrink-0 items-center gap-1">
          <button
            type="button"
            title={t('terminal.splitHorizontal')}
            aria-label={t('terminal.splitHorizontal')}
            onClick={() => splitPane(activeTab.activePaneId, 'horizontal')}
            className="rounded-md p-1.5 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            <Columns2 className="h-4 w-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            title={t('terminal.splitVertical')}
            aria-label={t('terminal.splitVertical')}
            onClick={() => splitPane(activeTab.activePaneId, 'vertical')}
            className="rounded-md p-1.5 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            <Rows2 className="h-4 w-4" aria-hidden="true" />
          </button>
          {hasMultiplePanes && (
            <button
              type="button"
              title={t('terminal.closePane')}
              aria-label={t('terminal.closePane')}
              onClick={() => {
                void closePane(activeTab.tabId, activeTab.activePaneId);
              }}
              className="rounded-md p-1.5 text-[var(--text-secondary)] transition-colors hover:bg-red-500/15 hover:text-red-400 cursor-pointer"
            >
              <SquareX className="h-4 w-4" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      <div className="relative min-h-0 flex-1 overflow-hidden">
        {tabs.map((tab) => {
          const isSelected = tab.tabId === activeTab.tabId;
          return (
            <div
              key={tab.tabId}
              role="tabpanel"
              data-testid={`workspace-tab-panel-${tab.tabId}`}
              className={
                isSelected
                  ? 'absolute inset-0 visible opacity-100 z-10'
                  : 'absolute inset-0 invisible opacity-0 pointer-events-none z-0'
              }
            >
              <SplitPaneNode
                tabId={tab.tabId}
                node={tab.root}
                activePaneId={tab.activePaneId}
                isTabVisible={isSelected && isWorkspaceVisible}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}
