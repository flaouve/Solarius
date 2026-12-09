import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
import { type SplitLeaf, useWorkspaceStore } from '../../stores/workspaceStore';
import { TerminalPane } from './TerminalPane';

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
}> = [];

const mockFitAddonInstances: Array<{
  fit: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
}> = [];

let webglShouldThrow = false;

vi.mock('@xterm/xterm', () => {
  class MockTerminal {
    options: Record<string, unknown>;
    cols = 80;
    rows = 24;
    open = vi.fn();
    loadAddon = vi.fn();
    write = vi.fn();
    onData = vi.fn(() => ({ dispose: vi.fn() }));
    dispose = vi.fn();
    focus = vi.fn();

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
    dispose = vi.fn();
    constructor() {
      if (webglShouldThrow) {
        throw new Error('WebGL2 unavailable');
      }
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
    sshConnect: vi.fn().mockResolvedValue('session-1'),
    sshSendInput: vi.fn().mockResolvedValue(undefined),
    sshResize: vi.fn().mockResolvedValue(undefined),
    sshDisconnect: vi.fn().mockResolvedValue(undefined),
    sshAcceptHostKey: vi.fn().mockResolvedValue(undefined),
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
    mockTerminalInstances.length = 0;
    mockFitAddonInstances.length = 0;
    resizeObserverCallbacks = [];
    webglShouldThrow = false;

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
      expect(updatedLeaf.sessionId).toBe('session-strict-2');
    });

    expect(sshConnect).toHaveBeenCalledTimes(2);
    expect(sshDisconnect).toHaveBeenCalledWith('session-strict-1');
  });
});
