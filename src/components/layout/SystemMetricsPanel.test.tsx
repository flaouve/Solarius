import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../i18n';
import { resetIpcClient, setIpcClient, type SolariusIpc, type SystemMetrics } from '../../lib/ipc';
import { useSettingsStore } from '../../stores/settingsStore';
import { useVaultStore } from '../../stores/vaultStore';
import { useWorkspaceStore, type WorkspaceTab } from '../../stores/workspaceStore';
import { SystemMetricsPanel } from './SystemMetricsPanel';

const GIB = 1024 ** 3;

function metrics(overrides: Partial<SystemMetrics> = {}): SystemMetrics {
  return {
    available: true,
    source: 'local',
    cpu_percent: 42,
    cpu_cores: 8,
    ram_used_bytes: 4 * GIB,
    ram_total_bytes: 16 * GIB,
    swap_used_bytes: 1 * GIB,
    swap_total_bytes: 2 * GIB,
    disk_used_bytes: 50 * GIB,
    disk_total_bytes: 100 * GIB,
    reason: null,
    ...overrides,
  };
}

function setTab(paneKind: 'local' | 'ssh', status: 'connected' | 'connecting' | 'disconnected', sessionId?: string, hostId?: string) {
  const tab: WorkspaceTab = {
    tabId: 't1',
    title: 'T',
    activePaneId: 'p1',
    root: { type: 'leaf', paneId: 'p1', paneKind, hostId, sessionId, status },
  };
  useWorkspaceStore.setState({ tabs: [tab], activeTabId: 't1' });
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('SystemMetricsPanel', () => {
  let local: ReturnType<typeof vi.fn>;
  let ssh: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    local = vi.fn().mockResolvedValue(metrics());
    ssh = vi.fn().mockResolvedValue(metrics({ source: 'ssh_proc' }));
    setIpcClient({ metricsPollLocal: local, metricsPollSsh: ssh } as unknown as SolariusIpc);
    useSettingsStore.setState({ metricsEnabled: true, metricsCollapsed: false, metricsIntervalMs: 1000 });
    useVaultStore.setState({
      status: { exists: true, unlocked: true, fido2_enabled: false, fido2_keys: [] },
      hosts: [
        {
          id: 'h1', group_id: null, label: 'H', hostname: 'x', port: 22, username: 'u',
          auth: { type: 'none' }, notes: '', tags: [], metrics_url: 'http://x:9100/metrics',
        },
      ],
    });
    useWorkspaceStore.setState({ tabs: [], activeTabId: null });
  });

  afterEach(() => {
    vi.useRealTimers();
    resetIpcClient();
  });

  it('renders CPU, cores, RAM, swap and disk for a connected local pane', async () => {
    setTab('local', 'connected');
    render(<SystemMetricsPanel />);
    await flush();
    expect(local).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('metric-cpu')).toHaveTextContent('42%');
    expect(screen.getByTestId('metrics-cores')).toHaveTextContent('8');
    expect(screen.getByTestId('metric-ram')).toHaveTextContent('25%');
    expect(screen.getByTestId('metric-swap')).toHaveTextContent('50%');
    expect(screen.getByTestId('metric-disk')).toHaveTextContent('50%');
  });

  it('polls ssh with session id and host metrics_url', async () => {
    setTab('ssh', 'connected', 's1', 'h1');
    render(<SystemMetricsPanel />);
    await flush();
    expect(ssh).toHaveBeenCalledWith('s1', 'http://x:9100/metrics');
    expect(local).not.toHaveBeenCalled();
  });

  it('colors bars by threshold', async () => {
    local.mockResolvedValue(
      metrics({ cpu_percent: 95, ram_used_bytes: 8 * GIB, swap_used_bytes: 0, disk_used_bytes: 70 * GIB }),
    );
    setTab('local', 'connected');
    render(<SystemMetricsPanel />);
    await flush();
    expect(screen.getByTestId('metric-cpu-bar')).toHaveAttribute('data-level', 'red');
    expect(screen.getByTestId('metric-ram-bar')).toHaveAttribute('data-level', 'accent');
    expect(screen.getByTestId('metric-disk-bar')).toHaveAttribute('data-level', 'amber');
    expect(screen.getByTestId('metric-cpu-bar').className).toContain('bg-red-500');
    expect(screen.getByTestId('metric-disk-bar').className).toContain('bg-amber-500');
    expect(screen.getByTestId('metric-ram-bar').className).toContain('bg-[var(--accent)]');
  });

  it('shows a clean notice when unavailable', async () => {
    local.mockResolvedValue(metrics({ available: false, reason: 'nope' }));
    setTab('local', 'connected');
    render(<SystemMetricsPanel />);
    await flush();
    expect(screen.getByTestId('metrics-unavailable')).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByTestId('metric-cpu')).toBeNull();
  });

  it('shows notice instead of throwing when poll rejects', async () => {
    local.mockRejectedValue(new Error('boom'));
    setTab('local', 'connected');
    render(<SystemMetricsPanel />);
    await flush();
    expect(screen.getByTestId('metrics-unavailable')).toBeInTheDocument();
  });

  it('polls on the interval', async () => {
    setTab('local', 'connected');
    render(<SystemMetricsPanel />);
    await flush();
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(local).toHaveBeenCalledTimes(3);
  });

  it('does not poll when pane is not connected', async () => {
    setTab('local', 'connecting');
    render(<SystemMetricsPanel />);
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(local).not.toHaveBeenCalled();
  });

  it('stops polling when the active tab closes', async () => {
    setTab('local', 'connected');
    render(<SystemMetricsPanel />);
    await flush();
    act(() => useWorkspaceStore.setState({ tabs: [], activeTabId: null }));
    local.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(local).not.toHaveBeenCalled();
  });

  it('stops polling when the pane disconnects', async () => {
    setTab('ssh', 'connected', 's1', 'h1');
    render(<SystemMetricsPanel />);
    await flush();
    act(() => setTab('ssh', 'disconnected', 's1', 'h1'));
    ssh.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(ssh).not.toHaveBeenCalled();
  });

  it('stops polling on vault lock', async () => {
    setTab('local', 'connected');
    render(<SystemMetricsPanel />);
    await flush();
    act(() =>
      useVaultStore.setState({ status: { exists: true, unlocked: false, fido2_enabled: false, fido2_keys: [] } }),
    );
    local.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(local).not.toHaveBeenCalled();
  });

  it('stops polling on unmount and ignores late responses', async () => {
    let resolve!: (m: SystemMetrics) => void;
    local.mockReturnValueOnce(new Promise<SystemMetrics>((r) => { resolve = r; }));
    setTab('local', 'connected');
    const { unmount } = render(<SystemMetricsPanel />);
    unmount();
    local.mockClear();
    await act(async () => { resolve(metrics()); await vi.advanceTimersByTimeAsync(5000); });
    expect(local).not.toHaveBeenCalled();
  });

  it('ignores a late response after switching to another host', async () => {
    let resolveFirst!: (m: SystemMetrics) => void;
    ssh.mockReturnValueOnce(new Promise<SystemMetrics>((r) => { resolveFirst = r; }));
    setTab('ssh', 'connected', 's1', 'h1');
    render(<SystemMetricsPanel />);
    ssh.mockResolvedValue(metrics({ source: 'ssh_proc', cpu_percent: 10 }));
    act(() => setTab('ssh', 'connected', 's2', 'h1'));
    await flush();
    await act(async () => { resolveFirst(metrics({ cpu_percent: 99 })); });
    expect(screen.getByTestId('metric-cpu')).toHaveTextContent('10%');
  });

  it('collapses to a header and stops polling', async () => {
    useSettingsStore.setState({ metricsCollapsed: true });
    setTab('local', 'connected');
    render(<SystemMetricsPanel />);
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(local).not.toHaveBeenCalled();
    expect(screen.queryByTestId('metric-cpu')).toBeNull();
  });

  it('renders nothing when disabled or no active pane', async () => {
    useSettingsStore.setState({ metricsEnabled: false });
    setTab('local', 'connected');
    const { container } = render(<SystemMetricsPanel />);
    expect(container).toBeEmptyDOMElement();
  });

  it('does not start overlapping polls while one is pending', async () => {
    ssh.mockReturnValue(new Promise<SystemMetrics>(() => {}));
    setTab('ssh', 'connected', 's1', 'h1');
    render(<SystemMetricsPanel />);
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(ssh).toHaveBeenCalledTimes(1);
  });

  it('a cancelled slow poll for s1 does not enable overlap on s2', async () => {
    let resolveS1!: (m: SystemMetrics) => void;
    ssh.mockImplementation((sid: string) =>
      sid === 's1'
        ? new Promise<SystemMetrics>((r) => { resolveS1 = r; })
        : new Promise<SystemMetrics>(() => {}),
    );
    setTab('ssh', 'connected', 's1', 'h1');
    render(<SystemMetricsPanel />);
    act(() => setTab('ssh', 'connected', 's2', 'h1'));
    await flush();
    await act(async () => { resolveS1(metrics()); });
    ssh.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(ssh).not.toHaveBeenCalled();
  });
});
