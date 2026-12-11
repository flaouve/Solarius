import { act, createEvent, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n';
import {
  resetIpcClient,
  setIpcClient,
  type SolariusError,
  type SolariusIpc,
  type TerminalEvent,
} from '../../lib/ipc';
import { applyTheme } from '../../lib/theme';
import { useSettingsStore } from '../../stores/settingsStore';
import { SOLARIUS_DND_MIME, type SplitLeaf, useWorkspaceStore } from '../../stores/workspaceStore';
import { AppShell } from '../layout/AppShell';
import { TerminalPane } from './TerminalPane';
import { disposeAllTerminalRuntimes } from './terminalRegistry';
import { WorkspaceTabs } from './WorkspaceTabs';

const mockTerminalInstances: Array<{
  options: Record<string, unknown>;
  cols: number;
  rows: number;
  open: ReturnType<typeof vi.fn>;
  loadAddon: ReturnType<typeof vi.fn>;
  write: ReturnType<typeof vi.fn>;
  onData: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
  refresh: ReturnType<typeof vi.fn>;
}> = [];

const mockFitAddonInstances: Array<{
  fit: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
}> = [];

let webglShouldThrow = false;
let webglLoadAddonShouldThrow = false;
const callOrder: string[] = [];

const mockWebglInstances: Array<{
  dispose: ReturnType<typeof vi.fn>;
  onContextLoss: ReturnType<typeof vi.fn>;
  triggerContextLoss: () => void;
}> = [];

vi.mock('@xterm/xterm', () => {
  class MockTerminal {
    options: Record<string, unknown>;
    cols = 80;
    rows = 24;
    open = vi.fn(() => {
      callOrder.push('term.open');
    });
    loadAddon = vi.fn((addon: unknown) => {
      if (addon && typeof addon === 'object' && 'onContextLoss' in addon) {
        callOrder.push('term.loadAddon(webgl)');
        if (webglLoadAddonShouldThrow) {
          throw new Error('WebGL loadAddon failed');
        }
      }
    });
    write = vi.fn();
    onData = vi.fn(() => ({ dispose: vi.fn() }));
    dispose = vi.fn();
    focus = vi.fn();
    refresh = vi.fn();

    constructor(options: Record<string, unknown> = {}) {
      this.options = { ...options };
      mockTerminalInstances.push(this);
    }
  }
  return { Terminal: MockTerminal };
});

vi.mock('@xterm/addon-fit', () => {
  class MockFitAddon {
    fit = vi.fn();
    dispose = vi.fn();
    constructor() {
      mockFitAddonInstances.push(this);
    }
  }
  return { FitAddon: MockFitAddon };
});

vi.mock('@xterm/addon-webgl', () => {
  class MockWebglAddon {
    private contextLossCallback: (() => void) | null = null;
    dispose = vi.fn();
    onContextLoss = vi.fn((cb: () => void) => {
      this.contextLossCallback = cb;
      return { dispose: vi.fn() };
    });
    triggerContextLoss = () => {
      this.contextLossCallback?.();
    };
    constructor() {
      callOrder.push('new WebglAddon');
      if (webglShouldThrow) {
        throw new Error('WebGL2 unavailable');
      }
      mockWebglInstances.push(this);
    }
  }
  return { WebglAddon: MockWebglAddon };
});

let resizeObserverCallbacks: Array<ResizeObserverCallback> = [];

class MockResizeObserver {
  observe = vi.fn();
  unobserve = vi.fn();
  disconnect = vi.fn();

  constructor(callback: ResizeObserverCallback) {
    resizeObserverCallbacks.push(callback);
  }
}

function createMockIpc(overrides: Partial<SolariusIpc> = {}): SolariusIpc {
  return {
    appInfo: vi.fn(),
    vaultStatus: vi.fn(),
    vaultCreate: vi.fn(),
    vaultUnlock: vi.fn(),
    vaultUnlockRecovery: vi.fn(),
    vaultLock: vi.fn(),
    vaultEnrollFido2: vi.fn(),
    vaultListHosts: vi.fn(),
    vaultUpsertHost: vi.fn(),
    vaultDeleteHost: vi.fn(),
    vaultListGroups: vi.fn(),
    vaultUpsertGroup: vi.fn(),
    vaultDeleteGroup: vi.fn(),
    vaultListKeys: vi.fn(),
    vaultUpsertKey: vi.fn(),
    vaultDeleteKey: vi.fn(),
    vaultExport: vi.fn(),
    vaultImport: vi.fn(),
    vaultImportInitial: vi.fn(),
    sshConnect: vi.fn().mockResolvedValue('session-1'),
    sshSendInput: vi.fn().mockResolvedValue(undefined),
    sshResize: vi.fn().mockResolvedValue(undefined),
    sshDisconnect: vi.fn().mockResolvedValue(undefined),
    metricsPollLocal: vi.fn().mockResolvedValue(null),
    metricsPollSsh: vi.fn().mockResolvedValue(null),
    sshAcceptHostKey: vi.fn().mockResolvedValue(undefined),
    sftpOpen: vi.fn(),
    sftpListDir: vi.fn().mockResolvedValue([]),
    sftpMkdir: vi.fn().mockResolvedValue(undefined),
    sftpRename: vi.fn().mockResolvedValue(undefined),
    sftpDelete: vi.fn().mockResolvedValue(undefined),
    sftpChmod: vi.fn().mockResolvedValue(undefined),
    sftpUpload: vi.fn(),
    sftpDownload: vi.fn(),
    sftpCancelTransfer: vi.fn().mockResolvedValue(false),
    sftpClose: vi.fn().mockResolvedValue(undefined),
    localPtySpawn: vi.fn().mockResolvedValue('local-1'),
    localPtySendInput: vi.fn().mockResolvedValue(undefined),
    localPtyResize: vi.fn().mockResolvedValue(undefined),
    localPtyClose: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function setupSingleTab(hostId = 'host-1'): { tabId: string; leaf: SplitLeaf } {
  const tabId = useWorkspaceStore.getState().openTab(hostId, 'prod-web');
  const tab = useWorkspaceStore.getState().tabs.find((t) => t.tabId === tabId)!;
  return { tabId, leaf: tab.root as SplitLeaf };
}

describe('TerminalPane', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    disposeAllTerminalRuntimes();
    mockTerminalInstances.length = 0;
    mockFitAddonInstances.length = 0;
    mockWebglInstances.length = 0;
    callOrder.length = 0;
    resizeObserverCallbacks = [];
    webglShouldThrow = false;
    webglLoadAddonShouldThrow = false;

    vi.stubGlobal('ResizeObserver', MockResizeObserver);
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 800 });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, value: 600 });

    await i18n.changeLanguage('en');
    applyTheme('dark');
    useSettingsStore.setState({
      theme: 'dark',
      language: 'en',
      fontFamily: "'JetBrains Mono', monospace",
      fontSize: 14,
      autoLockMinutes: 15,
    });
    useWorkspaceStore.setState({ tabs: [], activeTabId: null });
  });

  afterEach(() => {
    disposeAllTerminalRuntimes();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    resetIpcClient();
  });

  it('falls back to Canvas renderer when WebglAddon throws', async () => {
    webglShouldThrow = true;
    const sshConnect = vi.fn().mockResolvedValue('session-webgl-fallback');
    setIpcClient(createMockIpc({ sshConnect }));
    const { tabId, leaf } = setupSingleTab('host-1');

    render(<TerminalPane tabId={tabId} pane={leaf} isActive={true} />);

    await waitFor(() => {
      expect(sshConnect).toHaveBeenCalledTimes(1);
    });
    expect(mockFitAddonInstances).toHaveLength(1);
    expect(mockTerminalInstances[0].loadAddon).toHaveBeenCalledWith(mockFitAddonInstances[0]);
    expect(mockFitAddonInstances[0].fit).toHaveBeenCalled();
  });

  it('debounces sshResize on container ResizeObserver and preserves terminal on language and theme switch', async () => {
    vi.useFakeTimers();
    const sshConnect = vi.fn().mockResolvedValue('session-resize-1');
    const sshResize = vi.fn().mockResolvedValue(undefined);
    setIpcClient(createMockIpc({ sshConnect, sshResize }));
    const { tabId, leaf } = setupSingleTab('host-1');

    render(<TerminalPane tabId={tabId} pane={leaf} isActive={true} />);

    // Flush sshConnect promise resolution
    await act(async () => {
      await Promise.resolve();
    });
    expect(sshConnect).toHaveBeenCalledTimes(1);

    const term = mockTerminalInstances[0];
    const fitAddon = mockFitAddonInstances[0];
    fitAddon.fit.mockClear();

    // Simulate resize changing terminal dimensions
    term.cols = 120;
    term.rows = 40;
    act(() => {
      for (const cb of resizeObserverCallbacks) {
        cb([], {} as ResizeObserver);
      }
    });

    // Not called before 75ms debounce
    expect(sshResize).not.toHaveBeenCalled();

    // Trigger another resize before 75ms to verify debounce coalesces
    term.cols = 132;
    term.rows = 42;
    act(() => {
      vi.advanceTimersByTime(50);
      for (const cb of resizeObserverCallbacks) {
        cb([], {} as ResizeObserver);
      }
    });
    expect(sshResize).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(75);
      await Promise.resolve();
    });

    expect(fitAddon.fit).toHaveBeenCalledTimes(1);
    expect(sshResize).toHaveBeenCalledTimes(1);
    expect(sshResize).toHaveBeenCalledWith('session-resize-1', 132, 42);

    // Switch language 'en' -> 'tr' and theme 'dark' -> 'light'
    await act(async () => {
      useSettingsStore.getState().setLanguage('tr');
      useSettingsStore.getState().setTheme('light');
      await Promise.resolve();
    });

    // Live terminal is preserved and sshConnect is NOT called a second time
    expect(sshConnect).toHaveBeenCalledTimes(1);
    expect(term.dispose).not.toHaveBeenCalled();
  });

  it('opens HostKeyModal on host_key_prompt and calls sshAcceptHostKey', async () => {
    let capturedOnEvent: ((event: TerminalEvent) => void) | undefined;
    const sshConnect = vi.fn().mockImplementation(async (_hostId, _cols, _rows, onEvent) => {
      capturedOnEvent = onEvent;
      return 'session-tofu';
    });
    const sshAcceptHostKey = vi.fn().mockResolvedValue(undefined);
    setIpcClient(createMockIpc({ sshConnect, sshAcceptHostKey }));
    const { tabId, leaf } = setupSingleTab('host-1');

    render(<TerminalPane tabId={tabId} pane={leaf} isActive={true} />);

    await waitFor(() => {
      expect(sshConnect).toHaveBeenCalledTimes(1);
    });

    act(() => {
      capturedOnEvent?.({
        event: 'host_key_prompt',
        data: {
          request_id: 'req-42',
          host: '10.0.1.5',
          port: 2222,
          key_type: 'ssh-ed25519',
          fingerprint_sha256: 'SHA256:abcdef123456',
        },
      });
    });

    expect(screen.getByText('10.0.1.5:2222')).toBeInTheDocument();
    expect(screen.getByText('ssh-ed25519')).toBeInTheDocument();
    expect(screen.getByText('SHA256:abcdef123456')).toBeInTheDocument();

    const trustBtn = screen.getByRole('button', { name: /trust & connect/i });
    fireEvent.click(trustBtn);

    await waitFor(() => {
      expect(sshAcceptHostKey).toHaveBeenCalledWith('req-42', true);
    });
  });

  it('renders MITM alert without a trust button on host_key_mismatch', async () => {
    const mismatchErr: SolariusError = {
      kind: 'host_key_mismatch',
      message: 'Host key mismatch for 10.0.1.5: expected SHA256:aaa, got SHA256:bbb',
    };
    const sshConnect = vi.fn().mockRejectedValue(mismatchErr);
    setIpcClient(createMockIpc({ sshConnect }));
    const { tabId, leaf } = setupSingleTab('host-1');

    render(<TerminalPane tabId={tabId} pane={leaf} isActive={true} />);

    expect(
      await screen.findByText(/Host key mismatch for 10\.0\.1\.5: expected SHA256:aaa, got SHA256:bbb/i),
    ).toBeInTheDocument();

    expect(screen.queryByRole('button', { name: /trust/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /close/i })).toBeInTheDocument();
  });

  it('establishes a live session under React StrictMode double-mount', async () => {
    let callCount = 0;
    const sshConnect = vi.fn().mockImplementation(async () => {
      callCount += 1;
      return `session-strict-${callCount}`;
    });
    const sshDisconnect = vi.fn().mockResolvedValue(undefined);
    setIpcClient(createMockIpc({ sshConnect, sshDisconnect }));
    const { tabId, leaf } = setupSingleTab('host-1');

    render(
      <StrictMode>
        <TerminalPane tabId={tabId} pane={leaf} isActive={true} />
      </StrictMode>,
    );

    await waitFor(() => {
      const tab = useWorkspaceStore.getState().tabs.find((t) => t.tabId === tabId);
      const updatedLeaf = tab?.root as SplitLeaf;
      expect(updatedLeaf.status).toBe('connected');
      expect(updatedLeaf.sessionId).toBe('session-strict-1');
    });

    expect(sshConnect).toHaveBeenCalledTimes(1);
    expect(sshDisconnect).not.toHaveBeenCalled();
  });

  it('opens terminal before WebglAddon, registers onContextLoss, and falls back when loadAddon throws', async () => {
    const sshConnect = vi.fn().mockResolvedValue('session-webgl-order');
    setIpcClient(createMockIpc({ sshConnect }));
    const { tabId, leaf } = setupSingleTab('host-1');

    const { unmount } = render(<TerminalPane tabId={tabId} pane={leaf} isActive={true} />);
    await waitFor(() => {
      expect(sshConnect).toHaveBeenCalledTimes(1);
    });

    expect(callOrder.indexOf('term.open')).toBeLessThan(callOrder.indexOf('new WebglAddon'));
    expect(mockWebglInstances).toHaveLength(1);
    expect(mockWebglInstances[0].onContextLoss).toHaveBeenCalledTimes(1);
    act(() => {
      mockWebglInstances[0].triggerContextLoss();
    });
    expect(mockWebglInstances[0].dispose).toHaveBeenCalledTimes(1);

    unmount();
    disposeAllTerminalRuntimes();
    mockTerminalInstances.length = 0;
    mockWebglInstances.length = 0;
    webglLoadAddonShouldThrow = true;

    const { tabId: tabId2, leaf: leaf2 } = setupSingleTab('host-2');
    render(<TerminalPane tabId={tabId2} pane={leaf2} isActive={true} />);
    await waitFor(() => {
      expect(sshConnect).toHaveBeenCalledTimes(2);
    });
    expect(mockWebglInstances).toHaveLength(1);
    expect(mockWebglInstances[0].dispose).toHaveBeenCalledTimes(1);
  });

  it('preserves terminal runtime and Channel across unmount/remount and rejects pending prompt on closePane', async () => {
    let capturedOnEvent: ((event: TerminalEvent) => void) | undefined;
    const sshConnect = vi.fn().mockImplementation(async (_hostId, _cols, _rows, onEvent) => {
      capturedOnEvent = onEvent;
      return 'session-persist';
    });
    const sshAcceptHostKey = vi.fn().mockResolvedValue(undefined);
    const sshDisconnect = vi.fn().mockResolvedValue(undefined);
    setIpcClient(createMockIpc({ sshConnect, sshAcceptHostKey, sshDisconnect }));
    const { tabId, leaf } = setupSingleTab('host-1');

    const { unmount } = render(<TerminalPane tabId={tabId} pane={leaf} isActive={true} />);
    await waitFor(() => {
      expect(sshConnect).toHaveBeenCalledTimes(1);
    });

    const term = mockTerminalInstances[0];
    unmount();
    expect(term.dispose).not.toHaveBeenCalled();

    render(<TerminalPane tabId={tabId} pane={leaf} isActive={true} />);
    expect(mockTerminalInstances).toHaveLength(1);
    expect(sshConnect).toHaveBeenCalledTimes(1);

    act(() => {
      capturedOnEvent?.({ event: 'data', data: [65, 66] });
    });
    expect(term.write).toHaveBeenCalledTimes(1);

    act(() => {
      capturedOnEvent?.({
        event: 'host_key_prompt',
        data: {
          request_id: 'req-pending',
          host: '10.0.1.5',
          port: 22,
          key_type: 'ssh-ed25519',
          fingerprint_sha256: 'SHA256:xyz',
        },
      });
    });

    const rejectBtn = screen.getByRole('button', { name: /reject/i });
    term.focus.mockClear();
    fireEvent.focus(rejectBtn);
    expect(term.focus).not.toHaveBeenCalled();

    await act(async () => {
      await useWorkspaceStore.getState().closePane(tabId, leaf.paneId);
    });
    expect(sshAcceptHostKey).toHaveBeenCalledWith('req-pending', false);
    expect(term.dispose).toHaveBeenCalledTimes(1);
  });

  it('spawns local PTY when paneKind is local, forwards input via localPtySendInput, and preserves session on theme change', async () => {
    let capturedOnEvent: ((event: TerminalEvent) => void) | undefined;
    const localPtySpawn = vi.fn().mockImplementation(async (_cols, _rows, onEvent) => {
      capturedOnEvent = onEvent;
      return 'local-sess-1';
    });
    const localPtySendInput = vi.fn().mockResolvedValue(undefined);
    const localPtyClose = vi.fn().mockResolvedValue(undefined);
    const sshConnect = vi.fn();

    setIpcClient(
      createMockIpc({
        localPtySpawn,
        localPtySendInput,
        localPtyClose,
        sshConnect,
      }),
    );

    const tabId = useWorkspaceStore.getState().openLocalTab('Local Terminal');
    const tab = useWorkspaceStore.getState().tabs.find((t) => t.tabId === tabId)!;
    const leaf = tab.root as SplitLeaf;

    render(<TerminalPane tabId={tabId} pane={leaf} isActive={true} />);

    await waitFor(() => {
      expect(localPtySpawn).toHaveBeenCalledTimes(1);
    });
    expect(sshConnect).not.toHaveBeenCalled();

    const term = mockTerminalInstances[0];
    const onDataCb = term.onData.mock.calls[0]?.[0] as ((data: string) => void) | undefined;
    expect(onDataCb).toBeDefined();

    act(() => {
      onDataCb?.('ls\n');
    });
    expect(localPtySendInput).toHaveBeenCalledWith('local-sess-1', [108, 115, 10]);

    act(() => {
      capturedOnEvent?.({ event: 'data', data: [111, 107] });
    });
    expect(term.write).toHaveBeenCalledWith(new Uint8Array([111, 107]));

    // Changing theme updates xterm options without reconnecting or closing the active session
    act(() => {
      useSettingsStore.getState().setTheme('ayu-dark');
    });

    await waitFor(() => {
      expect(term.options.theme).toMatchObject({ background: '#0b0e14' });
    });
    expect(localPtySpawn).toHaveBeenCalledTimes(1);
    expect(localPtyClose).not.toHaveBeenCalled();
  });

  it('keeps inactive tab mounted without display:none and refreshes/focuses when tab becomes visible', async () => {
    const sshConnect = vi.fn().mockResolvedValue('session-tab-switch');
    setIpcClient(createMockIpc({ sshConnect }));

    const tab1 = useWorkspaceStore.getState().openTab('host-1', 'Tab One');
    const tab2 = useWorkspaceStore.getState().openTab('host-2', 'Tab Two');

    render(<WorkspaceTabs />);

    await waitFor(() => {
      expect(sshConnect).toHaveBeenCalledTimes(2);
    });

    const panel1 = screen.getByTestId(`workspace-tab-panel-${tab1}`);
    const panel2 = screen.getByTestId(`workspace-tab-panel-${tab2}`);

    expect(panel1).toHaveClass('invisible');
    expect(panel1).not.toHaveClass('hidden');
    expect(panel2).toHaveClass('visible');
    expect(panel2).not.toHaveClass('hidden');

    const term1 = mockTerminalInstances[0];
    const fitAddon1 = mockFitAddonInstances[0];
    term1.refresh.mockClear();
    term1.focus.mockClear();
    fitAddon1.fit.mockClear();

    act(() => {
      useWorkspaceStore.getState().setActiveTab(tab1);
    });

    await waitFor(() => {
      expect(fitAddon1.fit).toHaveBeenCalled();
      expect(term1.refresh).toHaveBeenCalledWith(0, Math.max(0, term1.rows - 1));
      expect(term1.focus).toHaveBeenCalled();
    });
  });

  it('auto-closes pane on clean exit after connected, but keeps pane open on connection error', async () => {
    let capturedOnEvent: ((event: TerminalEvent) => void) | undefined;
    const sshConnect = vi.fn().mockImplementation(async (_hostId, _cols, _rows, onEvent) => {
      capturedOnEvent = onEvent;
      return 'session-autoclose';
    });
    setIpcClient(createMockIpc({ sshConnect }));

    const { tabId, leaf } = setupSingleTab('host-1');
    const { unmount } = render(<TerminalPane tabId={tabId} pane={leaf} isActive={true} />);

    await waitFor(() => {
      expect(sshConnect).toHaveBeenCalledTimes(1);
    });

    act(() => {
      capturedOnEvent?.({ event: 'state_changed', data: { state: 'connected' } });
    });

    act(() => {
      capturedOnEvent?.({ event: 'state_changed', data: { state: 'disconnected', reason: '' } });
    });

    await waitFor(() => {
      expect(useWorkspaceStore.getState().tabs).toHaveLength(0);
    });

    unmount();
    disposeAllTerminalRuntimes();

    // Second case: disconnected with error without prior connected -> pane stays open
    let capturedOnEvent2: ((event: TerminalEvent) => void) | undefined;
    const sshConnect2 = vi.fn().mockImplementation(async (_hostId, _cols, _rows, onEvent) => {
      capturedOnEvent2 = onEvent;
      return 'session-err';
    });
    setIpcClient(createMockIpc({ sshConnect: sshConnect2 }));

    const { tabId: tabId2, leaf: leaf2 } = setupSingleTab('host-2');
    render(<TerminalPane tabId={tabId2} pane={leaf2} isActive={true} />);

    await waitFor(() => {
      expect(sshConnect2).toHaveBeenCalledTimes(1);
    });

    act(() => {
      capturedOnEvent2?.({
        event: 'state_changed',
        data: { state: 'disconnected', reason: 'Connection refused' },
      });
    });

    expect(useWorkspaceStore.getState().tabs).toHaveLength(1);
    const remainingLeaf = useWorkspaceStore.getState().tabs[0].root as SplitLeaf;
    expect(remainingLeaf.status).toBe('disconnected');
  });

  it('shows quadrant drop overlay on dragOver and splits target pane with dragged SSH host on drop (all 4 quadrants)', async () => {
    setIpcClient(createMockIpc());

    const quadrants: Array<{
      name: 'right' | 'left' | 'top' | 'bottom';
      clientX: number;
      clientY: number;
      expectedDirection: 'horizontal' | 'vertical';
      expectedPosition: 'before' | 'after';
    }> = [
      { name: 'right', clientX: 380, clientY: 150, expectedDirection: 'horizontal', expectedPosition: 'after' },
      { name: 'left', clientX: 20, clientY: 150, expectedDirection: 'horizontal', expectedPosition: 'before' },
      { name: 'top', clientX: 200, clientY: 20, expectedDirection: 'vertical', expectedPosition: 'before' },
      { name: 'bottom', clientX: 200, clientY: 280, expectedDirection: 'vertical', expectedPosition: 'after' },
    ];

    for (const q of quadrants) {
      useWorkspaceStore.setState({ tabs: [], activeTabId: null });
      const { tabId, leaf } = setupSingleTab('host-existing');
      const { unmount } = render(<TerminalPane tabId={tabId} pane={leaf} isActive={true} />);

      const paneEl = screen.getByTestId(`terminal-pane-${leaf.paneId}`);
      vi.spyOn(paneEl, 'getBoundingClientRect').mockReturnValue({
        left: 0,
        top: 0,
        width: 400,
        height: 300,
        right: 400,
        bottom: 300,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });

      const payload = JSON.stringify({
        paneKind: 'ssh',
        hostId: 'host-dragged',
        title: 'Dragged Host',
      });
      const dataTransfer = {
        types: [SOLARIUS_DND_MIME],
        dropEffect: 'none',
        getData: (mime: string) => (mime === SOLARIUS_DND_MIME ? payload : ''),
      };

      const dragOverEvent = createEvent.dragOver(paneEl);
      Object.assign(dragOverEvent, {
        clientX: q.clientX,
        clientY: q.clientY,
        dataTransfer,
      });
      fireEvent(paneEl, dragOverEvent);

      const overlay = screen.getByTestId('terminal-drop-overlay');
      expect(overlay).toHaveAttribute('data-quadrant', q.name);

      const dropEvent = createEvent.drop(paneEl);
      Object.assign(dropEvent, {
        clientX: q.clientX,
        clientY: q.clientY,
        dataTransfer,
      });
      fireEvent(paneEl, dropEvent);

      expect(screen.queryByTestId('terminal-drop-overlay')).toBeNull();

      const root = useWorkspaceStore.getState().tabs[0].root;
      expect(root.type).toBe('split');
      if (root.type === 'split') {
        expect(root.direction).toBe(q.expectedDirection);
        const newLeaf = q.expectedPosition === 'before' ? root.first : root.second;
        const existingLeaf = q.expectedPosition === 'before' ? root.second : root.first;
        expect(existingLeaf.type).toBe('leaf');
        expect(newLeaf.type).toBe('leaf');
        if (existingLeaf.type === 'leaf' && newLeaf.type === 'leaf') {
          expect(existingLeaf.paneId).toBe(leaf.paneId);
          expect(existingLeaf.hostId).toBe('host-existing');
          expect(newLeaf.paneKind).toBe('ssh');
          expect(newLeaf.hostId).toBe('host-dragged');
        }
      }

      unmount();
      disposeAllTerminalRuntimes();
    }
  });

  it('splits target pane with dragged Local Terminal payload on drop without duplicating existing SSH host', async () => {
    setIpcClient(createMockIpc());
    const { tabId, leaf } = setupSingleTab('host-existing');
    render(<TerminalPane tabId={tabId} pane={leaf} isActive={true} />);

    const paneEl = screen.getByTestId(`terminal-pane-${leaf.paneId}`);
    vi.spyOn(paneEl, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 400,
      height: 300,
      right: 400,
      bottom: 300,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const payload = JSON.stringify({
      paneKind: 'local',
      title: 'Local Terminal',
    });
    const dataTransfer = {
      types: [SOLARIUS_DND_MIME],
      dropEffect: 'none',
      getData: (mime: string) => (mime === SOLARIUS_DND_MIME ? payload : ''),
    };

    const dragOverEvent = createEvent.dragOver(paneEl);
    Object.assign(dragOverEvent, {
      clientX: 200,
      clientY: 280,
      dataTransfer,
    });
    fireEvent(paneEl, dragOverEvent);

    expect(screen.getByTestId('terminal-drop-overlay')).toHaveAttribute('data-quadrant', 'bottom');

    const dropEvent = createEvent.drop(paneEl);
    Object.assign(dropEvent, {
      clientX: 200,
      clientY: 280,
      dataTransfer,
    });
    fireEvent(paneEl, dropEvent);

    const root = useWorkspaceStore.getState().tabs[0].root;
    expect(root.type).toBe('split');
    if (root.type === 'split') {
      expect(root.direction).toBe('vertical');
      expect(root.first.type).toBe('leaf');
      expect(root.second.type).toBe('leaf');
      if (root.first.type === 'leaf' && root.second.type === 'leaf') {
        expect(root.first.paneId).toBe(leaf.paneId);
        expect(root.first.paneKind).toBe('ssh');
        expect(root.first.hostId).toBe('host-existing');
        expect(root.second.paneKind).toBe('local');
        expect(root.second.hostId).toBeUndefined();
      }
    }
  });

  it('ignores dragOver when drag payload is not a Solarius session drag', () => {
    setIpcClient(createMockIpc());
    const { tabId, leaf } = setupSingleTab('host-existing');
    render(<TerminalPane tabId={tabId} pane={leaf} isActive={true} />);

    const paneEl = screen.getByTestId(`terminal-pane-${leaf.paneId}`);
    fireEvent.dragOver(paneEl, {
      clientX: 380,
      clientY: 150,
      dataTransfer: {
        types: ['text/plain'],
        getData: () => 'hello',
      },
    });

    expect(screen.queryByTestId('terminal-drop-overlay')).toBeNull();
  });

  it('keeps terminal workspace mounted without display:none across AppShell section switches and triggers fit/refresh on return', async () => {
    const sshConnect = vi.fn().mockResolvedValue('session-section-switch');
    setIpcClient(
      createMockIpc({
        sshConnect,
        vaultListHosts: vi.fn().mockResolvedValue([]),
        vaultListGroups: vi.fn().mockResolvedValue([]),
        vaultListKeys: vi.fn().mockResolvedValue([]),
      }),
    );

    useWorkspaceStore.getState().openTab('host-1', 'Tab One');
    render(<AppShell />);

    await waitFor(() => {
      expect(sshConnect).toHaveBeenCalledTimes(1);
    });

    const terminalSection = screen.getByTestId('terminal-workspace-slot').closest('section');
    expect(terminalSection).not.toBeNull();

    // Switch to terminal section first
    fireEvent.click(screen.getByRole('button', { name: i18n.t('sidebar.terminal') }));
    expect(terminalSection).toHaveClass('visible', 'opacity-100', 'z-10');
    expect(terminalSection).not.toHaveClass('hidden');

    // Switch away to hosts section
    fireEvent.click(screen.getByRole('button', { name: i18n.t('sidebar.hosts') }));
    expect(terminalSection).toHaveClass('invisible', 'opacity-0', 'pointer-events-none', 'z-0');
    expect(terminalSection).not.toHaveClass('hidden');
    expect(screen.getByTestId('terminal-workspace-slot')).toBeInTheDocument();

    const term = mockTerminalInstances[0];
    const fitAddon = mockFitAddonInstances[0];
    term.refresh.mockClear();
    term.focus.mockClear();
    fitAddon.fit.mockClear();

    // Switch back to terminal section -> triggers fit(), refresh(), focus()
    fireEvent.click(screen.getByRole('button', { name: i18n.t('sidebar.terminal') }));
    expect(terminalSection).toHaveClass('visible', 'opacity-100', 'z-10');
    expect(terminalSection).not.toHaveClass('hidden');

    await waitFor(() => {
      expect(fitAddon.fit).toHaveBeenCalled();
      expect(term.refresh).toHaveBeenCalledWith(0, Math.max(0, term.rows - 1));
      expect(term.focus).toHaveBeenCalled();
    });
  });
});
