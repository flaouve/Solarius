import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Folder,
  FolderPlus,
  Pencil,
  Play,
  Plus,
  Search,
  Server,
  Trash2,
  X,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { HostGroup, HostSummary } from '../../lib/ipc';
import { useVaultStore } from '../../stores/vaultStore';
import { useWorkspaceStore } from '../../stores/workspaceStore';
import { GroupModal } from './GroupModal';
import { HostModal } from './HostModal';

export interface HostListProps {
  onOpenTerminal?: () => void;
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

/** Searchable host and group tree with CRUD modals and double-click-guarded Connect. */
export function HostList({ onOpenTerminal }: HostListProps) {
  const { t } = useTranslation();
  const hosts = useVaultStore((state) => state.hosts);
  const groups = useVaultStore((state) => state.groups);
  const vaultError = useVaultStore((state) => state.error);
  const clearError = useVaultStore((state) => state.clearError);
  const deleteHost = useVaultStore((state) => state.deleteHost);
  const deleteGroup = useVaultStore((state) => state.deleteGroup);
  const openTab = useWorkspaceStore((state) => state.openTab);

  const [searchQuery, setSearchQuery] = useState('');
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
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
  const [connectingIds, setConnectingIds] = useState<Record<string, boolean>>({});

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

  function handleConnect(host: HostSummary) {
    if (connectingRef.current.has(host.id)) {
      return;
    }
    connectingRef.current.add(host.id);
    setConnectingIds((prev) => ({ ...prev, [host.id]: true }));

    openTab(host.id, host.label);
    onOpenTerminal?.();

    const timer = window.setTimeout(() => {
      connectTimersRef.current.delete(timer);
      connectingRef.current.delete(host.id);
      setConnectingIds((prev) => {
        const next = { ...prev };
        delete next[host.id];
        return next;
      });
    }, 300);
    connectTimersRef.current.add(timer);
  }

  async function handleDeleteHost(hostId: string) {
    try {
      await deleteHost(hostId);
    } catch {
      // Error state is stored in vaultStore and surfaced in the alert banner.
    }
  }

  async function handleDeleteGroup(groupId: string) {
    try {
      await deleteGroup(groupId);
    } catch {
      // Error state is stored in vaultStore and surfaced in the alert banner.
    }
  }

  function toggleGroup(groupId: string) {
    setCollapsedGroups((prev) => ({ ...prev, [groupId]: !prev[groupId] }));
  }

  function renderHostCard(host: HostSummary) {
    const isConnecting = Boolean(connectingIds[host.id]);
    return (
      <div
        key={host.id}
        className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border-color)] bg-[var(--bg-secondary)] px-4 py-3 hover:border-[var(--accent)]/40 transition-colors"
      >
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <Server className="h-4 w-4 shrink-0 text-[var(--accent)]" aria-hidden="true" />
            <span className="font-medium text-sm truncate">{host.label}</span>
            {host.tags.map((tag) => (
              <span
                key={tag}
                className="rounded-md bg-[var(--accent-muted)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--accent)]"
              >
                {tag}
              </span>
            ))}
          </div>
          <p className="mt-0.5 text-xs font-mono text-[var(--text-secondary)] truncate">
            {host.username}@{host.hostname}:{host.port}
          </p>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => handleConnect(host)}
            disabled={isConnecting}
            aria-label={t('hosts.connectAria', { label: host.label })}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[var(--accent-hover)] disabled:opacity-60 cursor-pointer"
          >
            <Play className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{isConnecting ? t('hosts.connecting') : t('hosts.connect')}</span>
          </button>

          <button
            type="button"
            onClick={() => setHostModalState({ open: true, host })}
            aria-label={`${t('common.edit')} ${host.label}`}
            className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            <Pencil className="h-4 w-4" aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={() => void handleDeleteHost(host.id)}
            aria-label={`${t('hosts.deleteHost')} ${host.label}`}
            className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-red-500/15 hover:text-red-400 cursor-pointer"
          >
            <Trash2 className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      </div>
    );
  }

  function renderGroupNode(group: HostGroup, depth = 0, visited: Set<string> = new Set()) {
    if (visited.has(group.id)) {
      return null;
    }
    const nextVisited = new Set(visited);
    nextVisited.add(group.id);

    if (trimmedQuery && !groupHasMatchingContent(group.id)) {
      return null;
    }

    const isCollapsed = !trimmedQuery && Boolean(collapsedGroups[group.id]);
    const groupHosts = hostsByGroup.get(group.id) ?? [];
    const childGroups = childGroupsByParent.get(group.id) ?? [];

    return (
      <div key={group.id} className="space-y-2" style={{ marginLeft: depth > 0 ? `${depth * 16}px` : undefined }}>
        <div className="flex items-center justify-between rounded-lg bg-[var(--bg-tertiary)]/60 px-3 py-2">
          <button
            type="button"
            onClick={() => toggleGroup(group.id)}
            className="flex items-center gap-2 text-sm font-medium text-[var(--text-primary)] cursor-pointer"
          >
            {isCollapsed ? (
              <ChevronRight className="h-4 w-4 text-[var(--text-secondary)]" aria-hidden="true" />
            ) : (
              <ChevronDown className="h-4 w-4 text-[var(--text-secondary)]" aria-hidden="true" />
            )}
            <Folder className="h-4 w-4 text-[var(--accent)]" aria-hidden="true" />
            <span>{group.name}</span>
            <span className="text-xs text-[var(--text-secondary)]">({groupHosts.length})</span>
          </button>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setGroupModalState({ open: true, group })}
              aria-label={`${t('common.edit')} ${group.name}`}
              className="rounded-lg p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={() => void handleDeleteGroup(group.id)}
              aria-label={`${t('hosts.deleteGroup')} ${group.name}`}
              className="rounded-lg p-1 text-[var(--text-secondary)] hover:bg-red-500/15 hover:text-red-400 cursor-pointer"
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>

        {!isCollapsed && (
          <div className="space-y-2 pl-3">
            {groupHosts.map(renderHostCard)}
            {childGroups.map((child) => renderGroupNode(child, depth + 1, nextVisited))}
          </div>
        )}
      </div>
    );
  }

  const rootGroups = useMemo(() => {
    const roots = childGroupsByParent.get(null) ?? [];
    const reachable = new Set<string>();
    const queue = roots.map((g) => g.id);
    while (queue.length > 0) {
      const currentId = queue.shift()!;
      if (reachable.has(currentId)) {
        continue;
      }
      reachable.add(currentId);
      for (const child of childGroupsByParent.get(currentId) ?? []) {
        if (!reachable.has(child.id)) {
          queue.push(child.id);
        }
      }
    }

    const cycleRoots: HostGroup[] = [];
    for (const group of groups) {
      if (!reachable.has(group.id)) {
        cycleRoots.push(group);
        const compQueue = [group.id];
        while (compQueue.length > 0) {
          const id = compQueue.shift()!;
          if (reachable.has(id)) {
            continue;
          }
          reachable.add(id);
          for (const child of childGroupsByParent.get(id) ?? []) {
            if (!reachable.has(child.id)) {
              compQueue.push(child.id);
            }
          }
        }
      }
    }
    return [...roots, ...cycleRoots];
  }, [childGroupsByParent, groups]);

  return (
    <div className="flex h-full flex-col p-6 overflow-y-auto">
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-semibold tracking-tight">{t('hosts.title')}</h1>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setGroupModalState({ open: true, group: null })}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-color)] bg-[var(--bg-secondary)] px-3 py-2 text-xs font-medium hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            <FolderPlus className="h-4 w-4 text-[var(--accent)]" aria-hidden="true" />
            <span>{t('hosts.newGroup')}</span>
          </button>
          <button
            type="button"
            onClick={() => setHostModalState({ open: true, host: null })}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[var(--accent-hover)] cursor-pointer"
          >
            <Plus className="h-4 w-4" aria-hidden="true" />
            <span>{t('hosts.newHost')}</span>
          </button>
        </div>
      </div>

      <div className="relative mb-5">
        <Search
          className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--text-secondary)]"
          aria-hidden="true"
        />
        <input
          type="search"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder={t('hosts.searchPlaceholder')}
          className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-secondary)] py-2 pl-9 pr-3 text-sm focus:border-[var(--accent)] focus:outline-none"
        />
      </div>

      {vaultError && (
        <div
          role="alert"
          className="mb-4 flex items-center justify-between gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400"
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

      {hosts.length === 0 && groups.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-color)] p-8 text-center">
          <Server className="mb-3 h-8 w-8 text-[var(--text-secondary)] opacity-60" aria-hidden="true" />
          <p className="text-sm text-[var(--text-secondary)]">{t('hosts.noHosts')}</p>
        </div>
      ) : filteredHosts.length === 0 && trimmedQuery ? (
        <div className="flex flex-1 flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-color)] p-8 text-center">
          <p className="text-sm text-[var(--text-secondary)]">{t('hosts.noSearchResults')}</p>
        </div>
      ) : (
        <div className="space-y-4">
          {rootGroups.map((group) => renderGroupNode(group))}

          {ungroupedHosts.length > 0 && (
            <div className="space-y-2">
              {groups.length > 0 && (
                <h2 className="px-1 text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                  {t('hosts.ungrouped')}
                </h2>
              )}
              <div className="space-y-2">{ungroupedHosts.map(renderHostCard)}</div>
            </div>
          )}
        </div>
      )}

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
    </div>
  );
}
