import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App';
import i18n from './i18n';
import { resetIpcClient, setIpcClient, type SolariusIpc } from './lib/ipc';
import { applyTheme } from './lib/theme';
import { useSettingsStore } from './stores/settingsStore';
import { useVaultStore } from './stores/vaultStore';
import { useWorkspaceStore } from './stores/workspaceStore';

function createMockIpc(overrides: Partial<SolariusIpc> = {}): SolariusIpc {
  return {
    appInfo: vi.fn().mockResolvedValue({ name: 'Solarius', version: '0.1.0', vault_path: '/tmp/v' }),
    vaultStatus: vi.fn().mockResolvedValue({
      exists: true,
      unlocked: false,
      fido2_enabled: false,
      fido2_keys: [],
    }),
    vaultCreate: vi.fn().mockResolvedValue(undefined),
    vaultUnlock: vi.fn().mockResolvedValue(undefined),
    vaultUnlockRecovery: vi.fn().mockResolvedValue(undefined),
    vaultLock: vi.fn().mockResolvedValue(undefined),
    vaultEnrollFido2: vi.fn().mockResolvedValue('SOL-1234-5678'),
    vaultListHosts: vi.fn().mockResolvedValue([]),
    vaultUpsertHost: vi.fn(),
    vaultDeleteHost: vi.fn().mockResolvedValue(undefined),
    vaultListGroups: vi.fn().mockResolvedValue([]),
    vaultUpsertGroup: vi.fn(),
    vaultDeleteGroup: vi.fn().mockResolvedValue(undefined),
    vaultListKeys: vi.fn().mockResolvedValue([]),
    vaultUpsertKey: vi.fn(),
    vaultDeleteKey: vi.fn().mockResolvedValue(undefined),
    vaultExport: vi.fn().mockResolvedValue(undefined),
    vaultImport: vi.fn(),
    vaultImportInitial: vi.fn(),
    sshConnect: vi.fn(),
    sshSendInput: vi.fn(),
    sshResize: vi.fn(),
    sshDisconnect: vi.fn().mockResolvedValue(undefined),
    metricsPollLocal: vi.fn().mockResolvedValue(null),
    metricsPollSsh: vi.fn().mockResolvedValue(null),
    sshAcceptHostKey: vi.fn(),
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

describe('App', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('en');
    applyTheme('dark');
    useSettingsStore.setState({
      theme: 'dark',
      language: 'en',
      fontFamily: "'JetBrains Mono', 'Fira Code', monospace",
      fontSize: 14,
      autoLockMinutes: 15,
    });
    useVaultStore.setState({
      status: null,
      hosts: [],
      groups: [],
      keys: [],
      loading: false,
      error: null,
    });
    useWorkspaceStore.setState({
      tabs: [],
      activeTabId: null,
    });
  });

  afterEach(() => {
    resetIpcClient();
  });

  it('shows loading state while vault status is null', () => {
    const neverResolving = new Promise<never>(() => {});
    setIpcClient(createMockIpc({ vaultStatus: vi.fn().mockReturnValue(neverResolving) }));

    render(<App />);
    expect(screen.getByText(/checking vault status/i)).toBeInTheDocument();
  });

  it('renders VaultLockScreen when vault is locked', async () => {
    setIpcClient(
      createMockIpc({
        vaultStatus: vi.fn().mockResolvedValue({
          exists: true,
          unlocked: false,
          fido2_enabled: false,
          fido2_keys: [],
        }),
      }),
    );

    render(<App />);
    expect(await screen.findByText(/vault locked/i)).toBeInTheDocument();
  });

  it('renders AppShell and loads vault data when vault is unlocked', async () => {
    const vaultListHosts = vi.fn().mockResolvedValue([
      {
        id: 'h1',
        group_id: null,
        label: 'prod-web',
        hostname: '10.0.0.1',
        port: 22,
        username: 'root',
        auth: { type: 'none' },
        notes: '',
        tags: [],
      },
    ]);
    setIpcClient(
      createMockIpc({
        vaultStatus: vi.fn().mockResolvedValue({
          exists: true,
          unlocked: true,
          fido2_enabled: false,
          fido2_keys: [],
        }),
        vaultListHosts,
      }),
    );

    render(<App />);

    await waitFor(() => {
      expect(vaultListHosts).toHaveBeenCalledTimes(1);
    });
    expect(await screen.findByText('prod-web')).toBeInTheDocument();
    expect(screen.getByTestId('terminal-workspace-slot')).toBeInTheDocument();
  });

  it('initializes theme and language from settingsStore on mount', async () => {
    useSettingsStore.setState({ theme: 'light', language: 'tr' });
    setIpcClient(
      createMockIpc({
        vaultStatus: vi.fn().mockResolvedValue({
          exists: true,
          unlocked: false,
          fido2_enabled: false,
          fido2_keys: [],
        }),
      }),
    );

    render(<App />);

    expect(document.documentElement.dataset.theme).toBe('light');
    expect(await screen.findByText(/kasa kilitli/i)).toBeInTheDocument();
  });

  it('renders retryable error alert when initial vaultStatus fails', async () => {
    const vaultStatus = vi
      .fn()
      .mockRejectedValueOnce(new Error('IPC unavailable'))
      .mockResolvedValueOnce({
        exists: true,
        unlocked: false,
        fido2_enabled: false,
        fido2_keys: [],
      });
    setIpcClient(createMockIpc({ vaultStatus }));

    render(<App />);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('IPC unavailable');

    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(await screen.findByText(/vault locked/i)).toBeInTheDocument();
    expect(vaultStatus).toHaveBeenCalledTimes(2);
  });
});
