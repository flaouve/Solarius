import { create } from 'zustand';
import { disposeTerminalRuntime } from '../components/terminal/terminalRegistry';
import { ipc } from '../lib/ipc';

export type PaneKind = 'ssh' | 'local';
export type PaneStatus = 'idle' | 'connecting' | 'connected' | 'disconnected' | 'error';
export type SplitDirection = 'horizontal' | 'vertical';
export type SplitPosition = 'before' | 'after';

export const SOLARIUS_DND_MIME = 'application/x-solarius-session';

export type DropTargetPayload =
  | { paneKind: 'local'; title: string }
  | { paneKind: 'ssh'; hostId: string; title: string };

export interface SplitLeaf {
  type: 'leaf';
  paneId: string;
  paneKind: PaneKind;
  hostId?: string;
  sessionId?: string;
  status: PaneStatus;
  disconnectReason?: string;
}

export interface SplitBranch {
  type: 'split';
  id: string;
  direction: SplitDirection;
  first: SplitNode;
  second: SplitNode;
}

export type SplitNode = SplitLeaf | SplitBranch;

export interface WorkspaceTab {
  tabId: string;
  title: string;
  root: SplitNode;
  activePaneId: string;
}

export interface WorkspaceState {
  tabs: WorkspaceTab[];
  activeTabId: string | null;
  openTab: (hostId: string, title?: string) => string;
  openLocalTab: (title?: string) => string;
  setActiveTab: (tabId: string) => void;
  cycleTab: (delta: 1 | -1) => void;
  setActivePane: (tabId: string, paneId: string) => void;
  splitPane: (paneId: string, direction: SplitDirection, hostId?: string) => string | null;
  splitPaneLocal: (paneId: string, direction: SplitDirection) => string | null;
  splitPaneWithTarget: (
    targetPaneId: string,
    direction: SplitDirection,
    position: SplitPosition,
    target: DropTargetPayload,
  ) => string | null;
  setPaneSession: (paneId: string, sessionId: string | undefined) => void;
  setPaneStatus: (paneId: string, status: PaneStatus, disconnectReason?: string) => void;
  tryBeginConnect: (paneId: string) => boolean;
  closePane: (tabId: string, paneId: string) => Promise<void>;
  closeTab: (tabId: string) => Promise<void>;
  closeAllTabs: () => Promise<void>;
}

interface SessionToClose {
  sessionId: string;
  paneKind: PaneKind;
}

let idCounter = 0;
function nextId(prefix: string): string {
  idCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${idCounter}`;
}

function collectSessions(node: SplitNode): SessionToClose[] {
  if (node.type === 'leaf') {
    return node.sessionId ? [{ sessionId: node.sessionId, paneKind: node.paneKind }] : [];
  }
  return [...collectSessions(node.first), ...collectSessions(node.second)];
}

function collectPaneIds(node: SplitNode): string[] {
  if (node.type === 'leaf') {
    return [node.paneId];
  }
  return [...collectPaneIds(node.first), ...collectPaneIds(node.second)];
}

function disposePaneRuntimes(paneIds: string[]): void {
  for (const paneId of paneIds) {
    disposeTerminalRuntime(paneId);
  }
}

function findLeaf(node: SplitNode, paneId: string): SplitLeaf | null {
  if (node.type === 'leaf') {
    return node.paneId === paneId ? node : null;
  }
  return findLeaf(node.first, paneId) ?? findLeaf(node.second, paneId);
}

function firstLeafId(node: SplitNode): string {
  if (node.type === 'leaf') {
    return node.paneId;
  }
  return firstLeafId(node.first);
}

function mapLeaf(
  node: SplitNode,
  paneId: string,
  updater: (leaf: SplitLeaf) => SplitNode,
): { node: SplitNode; changed: boolean } {
  if (node.type === 'leaf') {
    if (node.paneId === paneId) {
      return { node: updater(node), changed: true };
    }
    return { node, changed: false };
  }

  const firstResult = mapLeaf(node.first, paneId, updater);
  if (firstResult.changed) {
    return {
      node: { ...node, first: firstResult.node },
      changed: true,
    };
  }

  const secondResult = mapLeaf(node.second, paneId, updater);
  if (secondResult.changed) {
    return {
      node: { ...node, second: secondResult.node },
      changed: true,
    };
  }

  return { node, changed: false };
}

function removeLeafFromTree(
  node: SplitNode,
  paneId: string,
): { node: SplitNode | null; removed: SplitLeaf | null } {
  if (node.type === 'leaf') {
    if (node.paneId === paneId) {
      return { node: null, removed: node };
    }
    return { node, removed: null };
  }

  const firstResult = removeLeafFromTree(node.first, paneId);
  if (firstResult.removed) {
    if (firstResult.node === null) {
      return { node: node.second, removed: firstResult.removed };
    }
    return {
      node: { ...node, first: firstResult.node },
      removed: firstResult.removed,
    };
  }

  const secondResult = removeLeafFromTree(node.second, paneId);
  if (secondResult.removed) {
    if (secondResult.node === null) {
      return { node: node.first, removed: secondResult.removed };
    }
    return {
      node: { ...node, second: secondResult.node },
      removed: secondResult.removed,
    };
  }

  return { node, removed: null };
}

async function disconnectSessions(sessions: SessionToClose[]): Promise<void> {
  if (sessions.length === 0) {
    return;
  }
  await Promise.allSettled(
    sessions.map(({ sessionId, paneKind }) =>
      paneKind === 'local'
        ? ipc.localPtyClose(sessionId).catch(() => {})
        : ipc.sshDisconnect(sessionId).catch(() => {}),
    ),
  );
}

export const useWorkspaceStore = create<WorkspaceState>((set, get) => ({
  tabs: [],
  activeTabId: null,

  openTab: (hostId, title) => {
    const tabId = nextId('tab');
    const paneId = nextId('pane');
    const newTab: WorkspaceTab = {
      tabId,
      title: title ?? hostId,
      activePaneId: paneId,
      root: {
        type: 'leaf',
        paneId,
        paneKind: 'ssh',
        hostId,
        status: 'idle',
      },
    };
    set((state) => ({
      tabs: [...state.tabs, newTab],
      activeTabId: tabId,
    }));
    return tabId;
  },

  openLocalTab: (title) => {
    const tabId = nextId('tab');
    const paneId = nextId('pane');
    const newTab: WorkspaceTab = {
      tabId,
      title: title ?? 'Local Terminal',
      activePaneId: paneId,
      root: {
        type: 'leaf',
        paneId,
        paneKind: 'local',
        status: 'idle',
      },
    };
    set((state) => ({
      tabs: [...state.tabs, newTab],
      activeTabId: tabId,
    }));
    return tabId;
  },

  setActiveTab: (tabId) => {
    set((state) => {
      if (!state.tabs.some((t) => t.tabId === tabId)) {
        return state;
      }
      return { activeTabId: tabId };
    });
  },

  cycleTab: (delta) => {
    set((state) => {
      if (state.tabs.length <= 1) {
        return state;
      }
      const currentIndex = state.tabs.findIndex((t) => t.tabId === state.activeTabId);
      if (currentIndex === -1) {
        return { activeTabId: state.tabs[0].tabId };
      }
      const nextIndex = (currentIndex + delta + state.tabs.length) % state.tabs.length;
      return { activeTabId: state.tabs[nextIndex].tabId };
    });
  },

  setActivePane: (tabId, paneId) => {
    set((state) => ({
      tabs: state.tabs.map((tab) => {
        if (tab.tabId !== tabId) {
          return tab;
        }
        if (!findLeaf(tab.root, paneId)) {
          return tab;
        }
        return { ...tab, activePaneId: paneId };
      }),
    }));
  },

  splitPane: (paneId, direction, hostId) => {
    const newPaneId = nextId('pane');
    let created = false;

    set((state) => ({
      tabs: state.tabs.map((tab) => {
        const result = mapLeaf(tab.root, paneId, (leaf) => {
          created = true;
          const isLocal = hostId === undefined && leaf.paneKind === 'local';
          const newLeaf: SplitLeaf = {
            type: 'leaf',
            paneId: newPaneId,
            paneKind: isLocal ? 'local' : 'ssh',
            hostId: isLocal ? undefined : (hostId ?? leaf.hostId),
            status: 'idle',
          };
          return {
            type: 'split',
            id: nextId('split'),
            direction,
            first: leaf,
            second: newLeaf,
          };
        });
        if (!result.changed) {
          return tab;
        }
        return {
          ...tab,
          root: result.node,
          activePaneId: newPaneId,
        };
      }),
    }));

    return created ? newPaneId : null;
  },

  splitPaneLocal: (paneId, direction) => {
    return get().splitPaneWithTarget(paneId, direction, 'after', {
      paneKind: 'local',
      title: 'Local Terminal',
    });
  },

  splitPaneWithTarget: (targetPaneId, direction, position, target) => {
    const newPaneId = nextId('pane');
    let created = false;

    set((state) => ({
      tabs: state.tabs.map((tab) => {
        const result = mapLeaf(tab.root, targetPaneId, (leaf) => {
          created = true;
          const newLeaf: SplitLeaf =
            target.paneKind === 'local'
              ? {
                  type: 'leaf',
                  paneId: newPaneId,
                  paneKind: 'local',
                  status: 'idle',
                }
              : {
                  type: 'leaf',
                  paneId: newPaneId,
                  paneKind: 'ssh',
                  hostId: target.hostId,
                  status: 'idle',
                };
          return {
            type: 'split',
            id: nextId('split'),
            direction,
            first: position === 'before' ? newLeaf : leaf,
            second: position === 'before' ? leaf : newLeaf,
          };
        });
        if (!result.changed) {
          return tab;
        }
        return {
          ...tab,
          root: result.node,
          activePaneId: newPaneId,
        };
      }),
    }));

    return created ? newPaneId : null;
  },

  setPaneSession: (paneId, sessionId) => {
    set((state) => ({
      tabs: state.tabs.map((tab) => {
        const result = mapLeaf(tab.root, paneId, (leaf) => ({
          ...leaf,
          sessionId,
        }));
        return result.changed ? { ...tab, root: result.node } : tab;
      }),
    }));
  },

  setPaneStatus: (paneId, status, disconnectReason) => {
    set((state) => ({
      tabs: state.tabs.map((tab) => {
        const result = mapLeaf(tab.root, paneId, (leaf) => ({
          ...leaf,
          status,
          disconnectReason,
        }));
        return result.changed ? { ...tab, root: result.node } : tab;
      }),
    }));
  },

  tryBeginConnect: (paneId) => {
    const tabs = get().tabs;
    let targetLeaf: SplitLeaf | null = null;
    for (const tab of tabs) {
      targetLeaf = findLeaf(tab.root, paneId);
      if (targetLeaf) {
        break;
      }
    }
    if (!targetLeaf) {
      return false;
    }
    if (targetLeaf.status === 'connecting' || targetLeaf.status === 'connected') {
      return false;
    }

    set((state) => ({
      tabs: state.tabs.map((tab) => {
        const result = mapLeaf(tab.root, paneId, (leaf) => ({
          ...leaf,
          status: 'connecting',
          disconnectReason: undefined,
        }));
        return result.changed ? { ...tab, root: result.node } : tab;
      }),
    }));
    return true;
  },

  closePane: async (tabId, paneId) => {
    const state = get();
    const tabIndex = state.tabs.findIndex((t) => t.tabId === tabId);
    if (tabIndex === -1) {
      return;
    }

    const tab = state.tabs[tabIndex];
    const { node: nextRoot, removed } = removeLeafFromTree(tab.root, paneId);
    if (!removed) {
      return;
    }

    const sessions = collectSessions(removed);
    const paneIds = collectPaneIds(removed);
    disposePaneRuntimes(paneIds);

    if (nextRoot === null) {
      const nextTabs = state.tabs.filter((t) => t.tabId !== tabId);
      const nextActiveTabId =
        state.activeTabId === tabId
          ? (nextTabs[Math.min(tabIndex, nextTabs.length - 1)]?.tabId ?? null)
          : state.activeTabId;
      set({ tabs: nextTabs, activeTabId: nextActiveTabId });
    } else {
      const nextActivePaneId =
        tab.activePaneId === paneId ? firstLeafId(nextRoot) : tab.activePaneId;
      set({
        tabs: state.tabs.map((t) =>
          t.tabId === tabId ? { ...t, root: nextRoot, activePaneId: nextActivePaneId } : t,
        ),
      });
    }

    await disconnectSessions(sessions);
  },

  closeTab: async (tabId) => {
    const state = get();
    const tabIndex = state.tabs.findIndex((t) => t.tabId === tabId);
    if (tabIndex === -1) {
      return;
    }

    const tab = state.tabs[tabIndex];
    const sessions = collectSessions(tab.root);
    const paneIds = collectPaneIds(tab.root);
    disposePaneRuntimes(paneIds);
    const nextTabs = state.tabs.filter((t) => t.tabId !== tabId);
    const nextActiveTabId =
      state.activeTabId === tabId
        ? (nextTabs[Math.min(tabIndex, nextTabs.length - 1)]?.tabId ?? null)
        : state.activeTabId;

    set({ tabs: nextTabs, activeTabId: nextActiveTabId });
    await disconnectSessions(sessions);
  },

  closeAllTabs: async () => {
    const state = get();
    const sessions = state.tabs.flatMap((tab) => collectSessions(tab.root));
    const paneIds = state.tabs.flatMap((tab) => collectPaneIds(tab.root));
    disposePaneRuntimes(paneIds);
    set({ tabs: [], activeTabId: null });
    await disconnectSessions(sessions);
  },
}));
