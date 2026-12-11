import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n';
import {
  resetIpcClient,
  setIpcClient,
  type HostSummary,
  type ImportReport,
  type SolariusError,
  type SolariusIpc,
  type VaultStatus,
} from '../../lib/ipc';
import { useSettingsStore } from '../../stores/settingsStore';
import { useVaultStore, type VaultState } from '../../stores/vaultStore';
import { AppShell } from '../layout/AppShell';
import { SettingsView } from '../settings/SettingsView';
import { PortabilityModal } from './PortabilityModal';

const { mockDialogOpen, mockDialogSave } = vi.hoisted(() => ({
  mockDialogOpen: vi.fn(),
  mockDialogSave: vi.fn(),
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: mockDialogOpen,
  save: mockDialogSave,
}));

function makeHost(overrides: Partial<HostSummary> = {}): HostSummary {
  return {
    id: 'host-existing-1',
    group_id: null,
    label: 'existing-prod',
    hostname: '10.0.0.5',
    port: 22,
    username: 'deploy',
    auth: { type: 'none' },
    notes: '',
    tags: [],
    ...overrides,
  };
}

function makeStatus(overrides: Partial<VaultStatus> = {}): VaultStatus {
  return {
    exists: true,
    unlocked: true,
    fido2_enabled: false,
    fido2_keys: [],
    ...overrides,
  };
}

function createMockIpc(overrides: Partial<SolariusIpc> = {}): SolariusIpc {
  return {
    appInfo: vi.fn().mockResolvedValue({ name: 'Solarius', version: '0.1.0', vault_path: '/tmp/v' }),
    vaultStatus: vi.fn().mockResolvedValue(makeStatus()),
    vaultCreate: vi.fn().mockResolvedValue(undefined),
    vaultUnlock: vi.fn().mockResolvedValue(undefined),
    vaultUnlockRecovery: vi.fn().mockResolvedValue(undefined),
    vaultLock: vi.fn().mockResolvedValue(undefined),
    vaultEnrollFido2: vi.fn().mockResolvedValue('SOL-1234-5678'),
    vaultListHosts: vi.fn().mockResolvedValue([makeHost()]),
    vaultUpsertHost: vi.fn(),
    vaultDeleteHost: vi.fn().mockResolvedValue(undefined),
    vaultListGroups: vi.fn().mockResolvedValue([]),
    vaultUpsertGroup: vi.fn(),
    vaultDeleteGroup: vi.fn().mockResolvedValue(undefined),
    vaultListKeys: vi.fn().mockResolvedValue([]),
    vaultUpsertKey: vi.fn(),
    vaultDeleteKey: vi.fn().mockResolvedValue(undefined),
    vaultExport: vi.fn().mockResolvedValue(undefined),
    vaultImport: vi.fn().mockResolvedValue({
      added_hosts: 0,
      renamed_hosts: 0,
      added_keys: 0,
      added_groups: 0,
    }),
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

const initialVaultActions = {
  loadVaultData: useVaultStore.getState().loadVaultData,
  refreshStatus: useVaultStore.getState().refreshStatus,
};

function resetVaultStore(overrides: Partial<VaultState> = {}): void {
  useVaultStore.setState({
    status: makeStatus(),
    hosts: [makeHost()],
    groups: [],
    keys: [],
    loading: false,
    error: null,
    loadVaultData: initialVaultActions.loadVaultData,
    refreshStatus: initialVaultActions.refreshStatus,
    ...overrides,
  });
}

describe('PortabilityModal & SettingsView Portability', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mockDialogOpen.mockReset();
    mockDialogSave.mockReset();
    await i18n.changeLanguage('en');
    useSettingsStore.setState({
      theme: 'dark',
      language: 'en',
      fontFamily: "'JetBrains Mono', monospace",
      fontSize: 14,
      autoLockMinutes: 15,
    });
    resetVaultStore();
  });

  afterEach(() => {
    resetVaultStore();
    resetIpcClient();
  });

  it('imports .solarius in Merge mode and preserves existing vault on InvalidCredentials error', async () => {
    const invalidCredsError: SolariusError = {
      kind: 'invalid_credentials',
      message: 'Decryption failed',
    };
    const report: ImportReport = {
      added_hosts: 2,
      renamed_hosts: 1,
      added_keys: 3,
      added_groups: 1,
    };

    const vaultImport = vi
      .fn()
      .mockRejectedValueOnce(invalidCredsError)
      .mockResolvedValueOnce(report);
    const loadVaultData = vi.fn().mockResolvedValue(undefined);
    const refreshStatus = vi.fn().mockResolvedValue(makeStatus());

    resetVaultStore({
      hosts: [makeHost({ id: 'keep-1', label: 'prod-keep' })],
      loadVaultData,
      refreshStatus,
    });
    mockDialogOpen.mockResolvedValue('/tmp/backup.solarius');
    setIpcClient(createMockIpc({ vaultImport }));

    render(<PortabilityModal initialMode="import" onClose={vi.fn()} />);

    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');

    // Merge mode should be selected by default
    expect(screen.getByRole('radio', { name: /merge/i })).toBeChecked();

    // Pick .solarius file
    fireEvent.click(screen.getByRole('button', { name: /choose \.solarius file/i }));
    await waitFor(() => {
      expect(mockDialogOpen).toHaveBeenCalledWith({
        multiple: false,
        filters: [{ name: 'Solarius Vault', extensions: ['solarius'] }],
      });
    });
    expect(await screen.findByText('/tmp/backup.solarius')).toBeInTheDocument();

    // First attempt: wrong password -> inline error, vaultStore untouched, loadVaultData NOT called
    const passwordInput = screen.getByLabelText(/source vault password/i);
    fireEvent.change(passwordInput, { target: { value: 'wrong-pass' } });
    fireEvent.click(screen.getByRole('button', { name: /import vault/i }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/incorrect master password/i);
    expect(vaultImport).toHaveBeenCalledWith('/tmp/backup.solarius', 'wrong-pass', 'merge');
    expect(loadVaultData).not.toHaveBeenCalled();
    expect(refreshStatus).not.toHaveBeenCalled();
    expect(useVaultStore.getState().error).toBeNull();
    expect(useVaultStore.getState().hosts).toHaveLength(1);
    expect(useVaultStore.getState().hosts[0].label).toBe('prod-keep');

    // Second attempt: valid password -> ImportReport displayed + vault reloaded
    fireEvent.change(passwordInput, { target: { value: 'correct-source-pass' } });
    fireEvent.click(screen.getByRole('button', { name: /import vault/i }));

    await waitFor(() => {
      expect(vaultImport).toHaveBeenLastCalledWith(
        '/tmp/backup.solarius',
        'correct-source-pass',
        'merge',
      );
      expect(loadVaultData).toHaveBeenCalledTimes(1);
      expect(refreshStatus).toHaveBeenCalledTimes(1);
    });

    const summary = await screen.findByTestId('import-report');
    expect(within(summary).getByText(/added hosts/i)).toBeInTheDocument();
    expect(within(summary).getByText('2')).toBeInTheDocument();
    expect(within(summary).getByText(/renamed hosts/i)).toBeInTheDocument();
    expect(within(summary).getByText(/added ssh keys/i)).toBeInTheDocument();
    expect(within(summary).getByText('3')).toBeInTheDocument();
    expect(within(summary).getByText(/added groups/i)).toBeInTheDocument();
    expect((passwordInput as HTMLInputElement).value).toBe('');
  });

  it('displays localized vault_format and security_key errors inline without mutating vaultStore', async () => {
    const vaultFormatErr: SolariusError = {
      kind: 'vault_format',
      message: 'corrupted vault header',
    };
    const secKeyRequiredErr: SolariusError = {
      kind: 'security_key_required',
      message: 'No FIDO2 device found',
    };
    const secKeyFailedErr: SolariusError = {
      kind: 'security_key_failed',
      message: 'Assertion failed',
    };

    const vaultImport = vi
      .fn()
      .mockRejectedValueOnce(vaultFormatErr)
      .mockRejectedValueOnce(secKeyRequiredErr)
      .mockRejectedValueOnce(secKeyFailedErr);
    const loadVaultData = vi.fn();

    resetVaultStore({ loadVaultData });
    mockDialogOpen.mockResolvedValue('/tmp/corrupt.solarius');
    setIpcClient(createMockIpc({ vaultImport }));

    render(<PortabilityModal initialMode="import" onClose={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: /choose \.solarius file/i }));
    await screen.findByText('/tmp/corrupt.solarius');

    const passwordInput = screen.getByLabelText(/source vault password/i);
    fireEvent.change(passwordInput, { target: { value: 'some-pass' } });

    // vault_format
    fireEvent.click(screen.getByRole('button', { name: /import vault/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/corrupted or has an invalid format/i);

    // security_key_required
    fireEvent.click(screen.getByRole('button', { name: /import vault/i }));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/no hardware security key detected/i);
    });

    // security_key_failed
    fireEvent.click(screen.getByRole('button', { name: /import vault/i }));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/security key verification failed/i);
    });

    expect(loadVaultData).not.toHaveBeenCalled();
    expect(useVaultStore.getState().error).toBeNull();
  });

  it('validates file and password before calling vaultImport and warns on Replace mode', async () => {
    const vaultImport = vi.fn().mockResolvedValue({
      added_hosts: 4,
      renamed_hosts: 0,
      added_keys: 1,
      added_groups: 2,
    });
    const onImported = vi.fn().mockResolvedValue(undefined);
    mockDialogOpen.mockResolvedValue('/tmp/full-replace.solarius');
    setIpcClient(createMockIpc({ vaultImport }));

    render(<PortabilityModal initialMode="import" onClose={vi.fn()} onImported={onImported} />);

    // Submit without file
    fireEvent.click(screen.getByRole('button', { name: /import vault/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/select a \.solarius file/i);
    expect(vaultImport).not.toHaveBeenCalled();

    // Choose file, submit without password
    fireEvent.click(screen.getByRole('button', { name: /choose \.solarius file/i }));
    await screen.findByText('/tmp/full-replace.solarius');
    fireEvent.click(screen.getByRole('button', { name: /import vault/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/enter the password/i);
    expect(vaultImport).not.toHaveBeenCalled();

    // Switch to Replace mode -> warning banner appears
    const replaceRadio = screen.getByRole('radio', { name: /replace/i });
    fireEvent.click(replaceRadio);
    expect(replaceRadio).toBeChecked();
    expect(screen.getByText(/permanently overwrite all current vault hosts/i)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/source vault password/i), {
      target: { value: 'replace-pass' },
    });
    fireEvent.click(screen.getByRole('button', { name: /import vault/i }));

    await waitFor(() => {
      expect(vaultImport).toHaveBeenCalledWith(
        '/tmp/full-replace.solarius',
        'replace-pass',
        'replace',
      );
      expect(onImported).toHaveBeenCalledTimes(1);
    });
    expect(await screen.findByTestId('import-report')).toBeInTheDocument();
  });

  it('exports .solarius via native save dialog and catches dialog rejections cleanly', async () => {
    const vaultExport = vi.fn().mockResolvedValue(undefined);
    mockDialogSave
      .mockRejectedValueOnce(new Error('XDG portal save unavailable'))
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce('/tmp/solarius-backup.solarius');

    mockDialogOpen.mockRejectedValueOnce(new Error('XDG portal open unavailable'));

    setIpcClient(createMockIpc({ vaultExport }));

    render(<PortabilityModal initialMode="export" onClose={vi.fn()} />);

    // 1. save() rejects -> inline alert shown, vaultExport NOT called
    fireEvent.click(screen.getByRole('button', { name: /choose destination & export/i }));
    const exportAlert = await screen.findByRole('alert');
    expect(exportAlert).toHaveTextContent('XDG portal save unavailable');
    expect(vaultExport).not.toHaveBeenCalled();

    // 2. save() cancelled (null) -> no error, vaultExport NOT called
    fireEvent.click(screen.getByRole('button', { name: /choose destination & export/i }));
    await waitFor(() => {
      expect(mockDialogSave).toHaveBeenCalledTimes(2);
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(vaultExport).not.toHaveBeenCalled();

    // 3. save() returns path -> vaultExport called & success banner displays path
    fireEvent.click(screen.getByRole('button', { name: /choose destination & export/i }));
    await waitFor(() => {
      expect(mockDialogSave).toHaveBeenLastCalledWith({
        defaultPath: 'solarius-backup.solarius',
        filters: [{ name: 'Solarius Vault', extensions: ['solarius'] }],
      });
      expect(vaultExport).toHaveBeenCalledWith('/tmp/solarius-backup.solarius');
    });
    expect(
      await screen.findByText(/vault exported successfully to \/tmp\/solarius-backup\.solarius/i),
    ).toBeInTheDocument();

    // Switch to Import tab and verify open() rejection is caught inline
    fireEvent.click(screen.getByRole('tab', { name: /import/i }));
    fireEvent.click(screen.getByRole('button', { name: /choose \.solarius file/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent('XDG portal open unavailable');
  });

  it('closes on Escape when idle but ignores Escape while submitting', async () => {
    let resolveExport!: () => void;
    const vaultExport = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveExport = resolve;
        }),
    );
    mockDialogSave.mockResolvedValue('/tmp/slow.solarius');
    setIpcClient(createMockIpc({ vaultExport }));

    const onClose = vi.fn();
    render(<PortabilityModal initialMode="export" onClose={onClose} />);

    // Escape closes when idle
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    onClose.mockClear();

    // Start export -> Escape ignored while submitting
    fireEvent.click(screen.getByRole('button', { name: /choose destination & export/i }));
    await waitFor(() => {
      expect(vaultExport).toHaveBeenCalledTimes(1);
    });

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      resolveExport();
    });

    await waitFor(() => {
      expect(
        screen.getByText(/vault exported successfully to \/tmp\/slow\.solarius/i),
      ).toBeInTheDocument();
    });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('renders SettingsView with Appearance, Terminal, FIDO2 enrollment, and Export/Import buttons without leaking modal errors to AppShell', async () => {
    const vaultImport = vi.fn().mockRejectedValue({
      kind: 'invalid_credentials',
      message: 'Bad password',
    } satisfies SolariusError);

    resetVaultStore({
      status: makeStatus({
        fido2_enabled: true,
        fido2_keys: [{ id: 'yk-1', label: 'YubiKey 5C' }],
      }),
    });
    mockDialogOpen.mockResolvedValue('/tmp/other.solarius');
    setIpcClient(createMockIpc({ vaultImport }));

    render(<AppShell />);

    // Navigate to Settings in AppShell
    fireEvent.click(screen.getByRole('button', { name: /settings/i }));

    // Existing sections preserved
    expect(screen.getByRole('heading', { name: /^appearance$/i })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /^terminal$/i })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /^vault & security$/i })).toBeInTheDocument();
    expect(screen.getByText('YubiKey 5C')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /enroll security key/i })).toBeInTheDocument();

    // Portability section buttons present
    expect(screen.getByRole('heading', { name: /vault portability/i })).toBeInTheDocument();
    const exportBtn = screen.getByRole('button', { name: /export \.solarius/i });
    const importBtn = screen.getByRole('button', { name: /import \.solarius/i });

    // Export opens modal in export tab
    fireEvent.click(exportBtn);
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('tab', { name: /export/i })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    fireEvent.click(within(dialog).getAllByRole('button', { name: /close/i })[0]);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Import opens modal in import tab, failed import shows alert ONLY inside modal, NOT in AppShell
    fireEvent.click(importBtn);
    const importDialog = screen.getByRole('dialog');
    expect(within(importDialog).getByRole('tab', { name: /import/i })).toHaveAttribute(
      'aria-selected',
      'true',
    );

    fireEvent.click(within(importDialog).getByRole('button', { name: /choose \.solarius file/i }));
    await within(importDialog).findByText('/tmp/other.solarius');
    fireEvent.change(within(importDialog).getByLabelText(/source vault password/i), {
      target: { value: 'bad-pass' },
    });
    fireEvent.click(within(importDialog).getByRole('button', { name: /import vault/i }));

    await within(importDialog).findByRole('alert');
    // Only 1 alert in the entire document (inside the modal), NOT a second AppShell banner!
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(useVaultStore.getState().error).toBeNull();
  });

  it('renders Turkish localized labels and vault_format error in tr locale', async () => {
    await i18n.changeLanguage('tr');
    const vaultImport = vi.fn().mockRejectedValue({
      kind: 'vault_format',
      message: 'bad magic',
    } satisfies SolariusError);
    mockDialogOpen.mockResolvedValue('/tmp/bozuk.solarius');
    setIpcClient(createMockIpc({ vaultImport }));

    const { unmount } = render(<SettingsView />);
    expect(screen.getByRole('heading', { name: /kasa taşınabilirliği/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '.solarius Dışa Aktar' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '.solarius İçe Aktar' })).toBeInTheDocument();
    unmount();

    render(<PortabilityModal initialMode="import" onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /\.solarius dosyası seç/i }));
    await screen.findByText('/tmp/bozuk.solarius');
    fireEvent.change(screen.getByLabelText(/kaynak kasa parolası/i), {
      target: { value: 'sifre' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Kasayı içe aktar' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/bozuk veya geçersiz/i);
  });

  it('displays inline alert without leaking to AppShell banner when ipc.vaultExport rejects with SolariusError', async () => {
    const vaultExport = vi.fn().mockRejectedValue({
      kind: 'io',
      message: 'Read-only destination filesystem',
    } satisfies SolariusError);
    mockDialogSave.mockResolvedValue('/tmp/readonly.solarius');
    setIpcClient(createMockIpc({ vaultExport }));

    render(<AppShell />);

    fireEvent.click(screen.getByRole('button', { name: /settings/i }));
    fireEvent.click(screen.getByRole('button', { name: /export \.solarius/i }));

    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /choose destination & export/i }));

    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent('Read-only destination filesystem');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(useVaultStore.getState().error).toBeNull();
  });

  it('guards against duplicate file picker dialogs and discards picker result after tab switch', async () => {
    let resolveSave!: (path: string | null) => void;
    let resolveOpen!: (path: string | null) => void;
    mockDialogSave.mockImplementationOnce(
      () =>
        new Promise<string | null>((resolve) => {
          resolveSave = resolve;
        }),
    );
    mockDialogOpen.mockImplementationOnce(
      () =>
        new Promise<string | null>((resolve) => {
          resolveOpen = resolve;
        }),
    );

    const vaultExport = vi.fn().mockResolvedValue(undefined);
    setIpcClient(createMockIpc({ vaultExport }));

    render(<PortabilityModal initialMode="export" onClose={vi.fn()} />);

    const exportBtn = screen.getByRole('button', { name: /choose destination & export/i });
    fireEvent.click(exportBtn);
    fireEvent.click(exportBtn);
    expect(mockDialogSave).toHaveBeenCalledTimes(1);

    // Switch to Import tab while save() is still pending -> resolving save() must NOT call vaultExport
    fireEvent.click(screen.getByRole('tab', { name: /import/i }));
    await act(async () => {
      resolveSave('/tmp/stale-export.solarius');
    });
    expect(vaultExport).not.toHaveBeenCalled();

    // Now trigger open() in Import tab, guard rapid second click, switch back to Export -> stale open() ignored
    const chooseBtn = screen.getByRole('button', { name: /choose \.solarius file/i });
    fireEvent.click(chooseBtn);
    fireEvent.click(chooseBtn);
    expect(mockDialogOpen).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('tab', { name: /^export$/i }));
    await act(async () => {
      resolveOpen('/tmp/stale-import.solarius');
    });

    fireEvent.click(screen.getByRole('tab', { name: /import/i }));
    expect(screen.queryByText('/tmp/stale-import.solarius')).not.toBeInTheDocument();
  });

  it('preserves ImportReport even when post-import vault reload rejects', async () => {
    const report: ImportReport = {
      added_hosts: 3,
      renamed_hosts: 1,
      added_keys: 2,
      added_groups: 0,
    };
    const vaultImport = vi.fn().mockResolvedValue(report);
    const loadVaultData = vi.fn().mockRejectedValue(new Error('Post-import reload failed'));
    const refreshStatus = vi.fn().mockResolvedValue(makeStatus());

    resetVaultStore({ loadVaultData, refreshStatus });
    mockDialogOpen.mockResolvedValue('/tmp/good-import.solarius');
    setIpcClient(createMockIpc({ vaultImport }));

    render(<PortabilityModal initialMode="import" onClose={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: /choose \.solarius file/i }));
    await screen.findByText('/tmp/good-import.solarius');
    fireEvent.change(screen.getByLabelText(/source vault password/i), {
      target: { value: 'valid-pass' },
    });
    fireEvent.click(screen.getByRole('button', { name: /import vault/i }));

    const summary = await screen.findByTestId('import-report');
    expect(within(summary).getByText('3')).toBeInTheDocument();
    expect(await screen.findByRole('alert')).toHaveTextContent('Post-import reload failed');
  });
});
