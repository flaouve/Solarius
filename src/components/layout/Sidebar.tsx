import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Folder,
  FolderPlus,
  FolderSync,
  Pencil,
  Play,
  Plus,
  Search,
  Server,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { HostGroup, HostSummary } from '../../lib/ipc';
import { useVaultStore } from '../../stores/vaultStore';
import { type DropTargetPayload, SOLARIUS_DND_MIME, useWorkspaceStore } from '../../stores/workspaceStore';
import { GroupModal } from '../hosts/GroupModal';
import { HostModal } from '../hosts/HostModal';
import { SystemMetricsPanel } from './SystemMetricsPanel';

export type NavSection = 'hosts' | 'keychain' | 'sftp' | 'settings' | 'terminal';

export interface SidebarProps {
  open?: boolean;
  activeSection: NavSection;
  onSelectSection: (section: NavSection) => void;
  onOpenSftp?: (hostId?: string) => void;
}

type SelectedTreeItem =
  | { type: 'host'; id: string }
  | { type: 'group'; id: string }
  | null;

function handleSessionDragStart(event: DragEvent, payload: DropTargetPayload) {
  event.dataTransfer.setData(SOLARIUS_DND_MIME, JSON.stringify(payload));
  event.dataTransfer.effectAllowed = 'copy';
}

function matchesSearch(host: HostSummary, query: string): boolean {
  if (!query) {
    return true;
  }
  const needle = query.toLowerCase();
  return (
    host.label.toLowerCase().includes(needle) ||
    host.hostname.toLowerCase().includes(needle) ||
    host.username.toLowerCase().includes(needle) ||
    host.tags.some((tag) => tag.toLowerCase().includes(needle))
  );
}

/** Ashy-Terminal-inspired 240px sidebar with top 5-icon bar, pinned Local Terminal, Group->Host tree, and bottom search. */
export function Sidebar({
  open = true,
  onSelectSection,
  onOpenSftp,
}: SidebarProps) {
  const { t } = useTranslation();
  const hosts = useVaultStore((state) => state.hosts);
  const groups = useVaultStore((state) => state.groups);
  const deleteHost = useVaultStore((state) => state.deleteHost);
  const deleteGroup = useVaultStore((state) => state.deleteGroup);
  const openTab = useWorkspaceStore((state) => state.openTab);
  const openLocalTab = useWorkspaceStore((state) => state.openLocalTab);

  const [searchQuery, setSearchQuery] = useState('');
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [selectedItem, setSelectedItem] = useState<SelectedTreeItem>(null);
  const [hostModalState, setHostModalState] = useState<{ open: boolean; host: HostSummary | null }>({
    open: false,
    host: null,
  });
  const [groupModalState, setGroupModalState] = useState<{ open: boolean; group: HostGroup | null }>({
    open: false,
    group: null,
  });

  const connectingRef = useRef<Set<string>>(new Set());
  const connectTimersRef = useRef<Set<number>>(new Set());

  useEffect(() => {
    const timers = connectTimersRef.current;
    return () => {
      for (const timer of timers) {
        window.clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  const trimmedQuery = searchQuery.trim();
  const filteredHosts = useMemo(
    () => hosts.filter((host) => matchesSearch(host, trimmedQuery)),
    [hosts, trimmedQuery],
  );

  const groupIds = useMemo(() => new Set(groups.map((g) => g.id)), [groups]);

  const ungroupedHosts = useMemo(
    () => filteredHosts.filter((h) => !h.group_id || !groupIds.has(h.group_id)),
    [filteredHosts, groupIds],
  );

  const hostsByGroup = useMemo(() => {
    const map = new Map<string, HostSummary[]>();
    for (const host of filteredHosts) {
      if (host.group_id && groupIds.has(host.group_id)) {
        const list = map.get(host.group_id) ?? [];
        list.push(host);
        map.set(host.group_id, list);
      }
    }
    return map;
  }, [filteredHosts, groupIds]);

  const childGroupsByParent = useMemo(() => {
    const map = new Map<string | null, HostGroup[]>();
    for (const group of groups) {
      const parentKey = group.parent_id && groupIds.has(group.parent_id) ? group.parent_id : null;
      const list = map.get(parentKey) ?? [];
      list.push(group);
      map.set(parentKey, list);
    }
    return map;
  }, [groups, groupIds]);

  const selectedHost = useMemo(
    () => (selectedItem?.type === 'host' ? hosts.find((h) => h.id === selectedItem.id) ?? null : null),
    [selectedItem, hosts],
  );

  const selectedGroup = useMemo(
    () => (selectedItem?.type === 'group' ? groups.find((g) => g.id === selectedItem.id) ?? null : null),
    [selectedItem, groups],
  );

  const hasSelection = Boolean(selectedHost || selectedGroup);

  function groupHasMatchingContent(groupId: string, visited: Set<string> = new Set()): boolean {
    if (visited.has(groupId)) {
      return false;
    }
    const nextVisited = new Set(visited);
    nextVisited.add(groupId);
    if ((hostsByGroup.get(groupId)?.length ?? 0) > 0) {
      return true;
    }
    const children = childGroupsByParent.get(groupId) ?? [];
    return children.some((child) => groupHasMatchingContent(child.id, nextVisited));
  }

  function handleConnectHost(host: HostSummary) {
    if (connectingRef.current.has(host.id)) {
      return;
    }
    connectingRef.current.add(host.id);
    openTab(host.id, host.label);
    onSelectSection('terminal');

    const timer = window.setTimeout(() => {
      connectTimersRef.current.delete(timer);
      connectingRef.current.delete(host.id);
    }, 300);
    connectTimersRef.current.add(timer);
  }

  function handleOpenLocalTerminal() {
    openLocalTab(t('sidebar.localTerminal', { defaultValue: 'Local Terminal' }));
    onSelectSection('terminal');
  }

  function handleEditSelected() {
    if (selectedHost) {
      setHostModalState({ open: true, host: selectedHost });
      return;
    }
    if (selectedGroup) {
      setGroupModalState({ open: true, group: selectedGroup });
    }
  }

  async function handleDeleteSelected() {
    if (selectedHost) {
      try {
        await deleteHost(selectedHost.id);
        setSelectedItem(null);
      } catch {
        // Error state is stored in vaultStore and surfaced in AppShell.
      }
      return;
    }
    if (selectedGroup) {
      try {
        await deleteGroup(selectedGroup.id);
        setSelectedItem(null);
      } catch {
        // Error state is stored in vaultStore and surfaced in AppShell.
      }
    }
  }

  function handleOpenSftp() {
    onOpenSftp?.(selectedHost?.id);
    onSelectSection('sftp');
  }

  function renderHostRow(host: HostSummary, depth: number) {
    const isSelected = selectedItem?.type === 'host' && selectedItem.id === host.id;
    return (
      <div
        key={host.id}
        draggable
        onDragStart={(e) =>
          handleSessionDragStart(e, { paneKind: 'ssh', hostId: host.id, title: host.label })
        }
        style={{ paddingLeft: `${10 + depth * 14}px` }}
        onClick={() => setSelectedItem({ type: 'host', id: host.id })}
        onDoubleClick={() => handleConnectHost(host)}
        className={`group flex items-center justify-between gap-1.5 rounded-md pr-1.5 py-1 text-xs transition-colors cursor-pointer ${
          isSelected
            ? 'bg-[var(--accent-muted)] text-[var(--text-primary)]'
            : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
        }`}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Server
            className={`h-3.5 w-3.5 shrink-0 ${isSelected ? 'text-[var(--accent)]' : 'opacity-75'}`}
            aria-hidden="true"
          />
          <span className="truncate font-medium">{host.label}</span>
        </div>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            handleConnectHost(host);
          }}
          aria-label={t('hosts.connectAria', { label: host.label })}
          title={t('hosts.connect')}
          className="rounded p-1 text-[var(--text-secondary)] opacity-0 transition-opacity hover:bg-[var(--accent-muted)] hover:text-[var(--accent)] group-hover:opacity-100 focus:opacity-100 cursor-pointer"
        >
          <Play className="h-3 w-3" aria-hidden="true" />
        </button>
      </div>
    );
  }

  function renderGroupTree(group: HostGroup, depth: number, visited: Set<string> = new Set()) {
    if (visited.has(group.id)) {
      return null;
    }
    if (trimmedQuery && !groupHasMatchingContent(group.id)) {
      return null;
    }

    const nextVisited = new Set(visited);
    nextVisited.add(group.id);

    const groupHosts = hostsByGroup.get(group.id) ?? [];
    const childGroups = childGroupsByParent.get(group.id) ?? [];
    const isCollapsed = Boolean(collapsedGroups[group.id]) && !trimmedQuery;
    const isSelected = selectedItem?.type === 'group' && selectedItem.id === group.id;

    return (
      <div key={group.id} className="space-y-0.5">
        <button
          type="button"
          style={{ paddingLeft: `${8 + depth * 14}px` }}
          onClick={() => {
            setSelectedItem({ type: 'group', id: group.id });
            setCollapsedGroups((prev) => ({ ...prev, [group.id]: !prev[group.id] }));
          }}
          aria-expanded={!isCollapsed}
          className={`flex w-full items-center gap-1.5 rounded-md pr-2 py-1 text-left text-xs font-medium transition-colors cursor-pointer ${
            isSelected
              ? 'bg-[var(--accent-muted)] text-[var(--text-primary)]'
              : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
          }`}
        >
          {isCollapsed ? (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 opacity-70" aria-hidden="true" />
          ) : (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-70" aria-hidden="true" />
          )}
          <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{group.name}</span>
        </button>

        {!isCollapsed && (
          <div className="space-y-0.5">
            {childGroups.map((child) => renderGroupTree(child, depth + 1, nextVisited))}
            {groupHosts.map((host) => renderHostRow(host, depth + 1))}
          </div>
        )}
      </div>
    );
  }

  const rootGroups = childGroupsByParent.get(null) ?? [];

  if (!open) {
    return null;
  }

  return (
    <>
      <aside
        aria-label="Primary navigation"
        className="flex h-full w-[240px] shrink-0 flex-col border-r border-[var(--border-color)] bg-[var(--sidebar-bg)] text-[var(--text-primary)]"
      >
        {/* Top 5-icon action bar */}
        <div className="flex h-9 shrink-0 items-center justify-between border-b border-[var(--border-color)] px-2">
          <button
            type="button"
            onClick={() => setHostModalState({ open: true, host: null })}
            aria-label={t('hosts.newHost')}
            title={t('hosts.newHost')}
            className="flex h-7 w-7 items-center justify-center rounded text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={() => setGroupModalState({ open: true, group: null })}
            aria-label={t('hosts.newGroup')}
            title={t('hosts.newGroup')}
            className="flex h-7 w-7 items-center justify-center rounded text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            <FolderPlus className="h-3.5 w-3.5" aria-hidden="true" />
          </button>

          <button
            type="button"
            disabled={!hasSelection}
            onClick={handleEditSelected}
            aria-label={t('common.edit')}
            title={t('common.edit')}
            className="flex h-7 w-7 items-center justify-center rounded text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-35 disabled:pointer-events-none cursor-pointer"
          >
            <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={handleOpenSftp}
            aria-label={t('sidebar.sftp')}
            title={t('sidebar.sftp')}
            className="flex h-7 w-7 items-center justify-center rounded text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            <FolderSync className="h-3.5 w-3.5" aria-hidden="true" />
          </button>

          <button
            type="button"
            disabled={!hasSelection}
            onClick={() => void handleDeleteSelected()}
            aria-label={t('common.delete')}
            title={t('common.delete')}
            className="flex h-7 w-7 items-center justify-center rounded text-[var(--text-secondary)] transition-colors hover:bg-red-500/15 hover:text-red-400 disabled:opacity-35 disabled:pointer-events-none cursor-pointer"
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>

        {/* Scrollable session tree */}
        <div className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5 space-y-1">
          {/* Pinned Local Terminal entry */}
          <button
            type="button"
            draggable
            onDragStart={(e) =>
              handleSessionDragStart(e, {
                paneKind: 'local',
                title: t('sidebar.localTerminal', { defaultValue: 'Local Terminal' }),
              })
            }
            onClick={handleOpenLocalTerminal}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            <Terminal className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" aria-hidden="true" />
            <span className="truncate">
              {t('sidebar.localTerminal', { defaultValue: 'Local Terminal' })}
            </span>
          </button>

          <div className="my-1 border-t border-[var(--border-color)]/60" />

          {/* Group -> Host tree */}
          {hosts.length === 0 && groups.length === 0 ? (
            <p className="px-2 py-3 text-[11px] text-[var(--text-secondary)]">
              {t('sidebar.noSessions', { defaultValue: 'No saved hosts yet.' })}
            </p>
          ) : filteredHosts.length === 0 && trimmedQuery ? (
            <p className="px-2 py-3 text-[11px] text-[var(--text-secondary)]">
              {t('hosts.noSearchResults')}
            </p>
          ) : (
            <div className="space-y-0.5">
              {rootGroups.map((group) => renderGroupTree(group, 0))}
              {ungroupedHosts.map((host) => renderHostRow(host, 0))}
            </div>
          )}
        </div>

        <SystemMetricsPanel />

        {/* Bottom search sessions input */}
        <div className="shrink-0 border-t border-[var(--border-color)] p-2">
          <div className="relative flex items-center">
            <Search
              className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-[var(--text-secondary)]"
              aria-hidden="true"
            />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t('sidebar.searchSessions', { defaultValue: 'Search sessions...' })}
              aria-label={t('sidebar.searchSessions', { defaultValue: 'Search sessions...' })}
              className="w-full rounded-md border border-[var(--border-color)] bg-[var(--bg-primary)] py-1.5 pl-8 pr-7 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-secondary)] focus:border-[var(--accent)] focus:outline-none"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label={t('common.close')}
                className="absolute right-1.5 rounded p-0.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                <X className="h-3 w-3" aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      </aside>

      {hostModalState.open && (
        <HostModal
          host={hostModalState.host}
          onClose={() => setHostModalState({ open: false, host: null })}
        />
      )}

      {groupModalState.open && (
        <GroupModal
          group={groupModalState.group}
          onClose={() => setGroupModalState({ open: false, group: null })}
        />
      )}
    </>
  );
}
