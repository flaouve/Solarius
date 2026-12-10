import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useWorkspaceStore } from './workspaceStore';
import { setIpcClient } from '../lib/ipc';

describe('workspaceStore', () => {
  const disconnectMock = vi.fn().mockResolvedValue(undefined);
  const localPtyCloseMock = vi.fn().mockResolvedValue(undefined);

  beforeEach(() => {
    disconnectMock.mockClear();
    localPtyCloseMock.mockClear();
    setIpcClient({
      sshDisconnect: disconnectMock,
      localPtyClose: localPtyCloseMock,
    } as never);
    useWorkspaceStore.setState({ tabs: [], activeTabId: null });
  });

  it('closing a split tab disconnects every leaf session in its subtree', async () => {
    const store = useWorkspaceStore.getState();
    const tabId = store.openTab('host-1');
    const root = useWorkspaceStore.getState().tabs[0].root;
    const firstPaneId = root.type === 'leaf' ? root.paneId : '';
    store.setPaneSession(firstPaneId, 'sess-1');
    const secondPaneId = store.splitPane(firstPaneId, 'horizontal');
    store.setPaneSession(secondPaneId!, 'sess-2');

    await store.closeTab(tabId);
    expect(disconnectMock).toHaveBeenCalledWith('sess-1');
    expect(disconnectMock).toHaveBeenCalledWith('sess-2');
    expect(useWorkspaceStore.getState().tabs).toHaveLength(0);
    expect(useWorkspaceStore.getState().activeTabId).toBeNull();
  });

  it('closing a single pane in a split disconnects its session and promotes its sibling', async () => {
    const store = useWorkspaceStore.getState();
    const tabId = store.openTab('host-1');
    const root = useWorkspaceStore.getState().tabs[0].root;
    const firstPaneId = root.type === 'leaf' ? root.paneId : '';
    store.setPaneSession(firstPaneId, 'sess-1');
    const secondPaneId = store.splitPane(firstPaneId, 'vertical');
    store.setPaneSession(secondPaneId!, 'sess-2');

    await store.closePane(tabId, firstPaneId);
    expect(disconnectMock).toHaveBeenCalledTimes(1);
    expect(disconnectMock).toHaveBeenCalledWith('sess-1');
    const tab = useWorkspaceStore.getState().tabs[0];
    expect(tab.root.type).toBe('leaf');
    if (tab.root.type === 'leaf') {
      expect(tab.root.paneId).toBe(secondPaneId);
      expect(tab.root.sessionId).toBe('sess-2');
    }
  });

  it('blocks duplicate connect calls while pane status is connecting', () => {
    const store = useWorkspaceStore.getState();
    store.openTab('host-1');
    const paneId = (useWorkspaceStore.getState().tabs[0].root as { paneId: string }).paneId;
    expect(store.tryBeginConnect(paneId)).toBe(true);
    expect(store.tryBeginConnect(paneId)).toBe(false);
  });

  it('openLocalTab + splitPaneLocal + closeTab invokes localPtyClose for every local leaf pane', async () => {
    const store = useWorkspaceStore.getState();
    const tabId = store.openLocalTab('Local Terminal');
    const root = useWorkspaceStore.getState().tabs[0].root;
    expect(root.type).toBe('leaf');
    const firstPaneId = root.type === 'leaf' ? root.paneId : '';
    if (root.type === 'leaf') {
      expect(root.paneKind).toBe('local');
      expect(root.hostId).toBeUndefined();
    }
    store.setPaneSession(firstPaneId, 'local-sess-1');

    const secondPaneId = store.splitPaneLocal(firstPaneId, 'horizontal');
    expect(secondPaneId).toBeTruthy();
    store.setPaneSession(secondPaneId!, 'local-sess-2');

    await store.closeTab(tabId);
    expect(localPtyCloseMock).toHaveBeenCalledWith('local-sess-1');
    expect(localPtyCloseMock).toHaveBeenCalledWith('local-sess-2');
    expect(disconnectMock).not.toHaveBeenCalled();
    expect(useWorkspaceStore.getState().tabs).toHaveLength(0);
  });
});
