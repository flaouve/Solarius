import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n';
import {
  resetIpcClient,
  setIpcClient,
  type HostKeyPromptData,
  type HostSummary,
  type RemoteFileEntry,
  type SolariusError,
  type SolariusIpc,
  type TransferProgress,
} from '../../lib/ipc';
import { useVaultStore } from '../../stores/vaultStore';
import { SftpBrowser } from './SftpBrowser';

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
    id: 'host-1',
    group_id: null,
    label: 'prod-web',
    hostname: '10.0.1.10',
    port: 22,
    username: 'deploy',
    auth: { type: 'none' },
    notes: '',
    tags: [],
    ...overrides,
  };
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
    sshConnect: vi.fn(),
    sshSendInput: vi.fn(),
    sshResize: vi.fn(),
    sshDisconnect: vi.fn(),
    sshAcceptHostKey: vi.fn().mockResolvedValue(undefined),
    sftpOpen: vi.fn().mockResolvedValue('sftp-1'),
    sftpListDir: vi.fn().mockResolvedValue([]),
    sftpMkdir: vi.fn().mockResolvedValue(undefined),
    sftpRename: vi.fn().mockResolvedValue(undefined),
    sftpDelete: vi.fn().mockResolvedValue(undefined),
    sftpChmod: vi.fn().mockResolvedValue(undefined),
    sftpUpload: vi.fn().mockResolvedValue('tr-1'),
    sftpDownload: vi.fn().mockResolvedValue('tr-2'),
    sftpCancelTransfer: vi.fn().mockResolvedValue(true),
    sftpClose: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

const ROOT_ENTRIES: RemoteFileEntry[] = [
  {
    name: 'şğıöüç klasör',
    path: '/şğıöüç klasör',
    is_dir: true,
    is_symlink: false,
    size: 0,
    permissions: 0o40755,
    modified_unix: 1700000000,
  },
  {
    name: 'root',
    path: '/root',
    is_dir: true,
    is_symlink: false,
    size: 0,
    permissions: 0o40700,
    modified_unix: 1700000000,
  },
  {
    name: 'current-link',
    path: '/current-link',
    is_dir: false,
    is_symlink: true,
    size: 24,
    permissions: 0o120777,
    modified_unix: 1700000000,
  },
  {
    name: 'notlarım şğıöüç.txt',
    path: '/notlarım şğıöüç.txt',
    is_dir: false,
    is_symlink: false,
    size: 2048,
    permissions: 0o100644,
    modified_unix: 1700000100,
  },
];

describe('SftpBrowser', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('en');
    useVaultStore.setState({
      status: { exists: true, unlocked: true, fido2_enabled: false, fido2_keys: [] },
      hosts: [makeHost()],
      groups: [],
      keys: [],
      loading: false,
      error: null,
    });
  });

  afterEach(() => {
    resetIpcClient();
  });

  it('navigates directories via breadcrumbs, handles UTF-8/spaces and symlinks, shows permission denied toast without clearing session, and triggers cancel on active transfer', async () => {
    const subEntries: RemoteFileEntry[] = [
      {
        name: 'alt dizin boşluklu',
        path: '/şğıöüç klasör/alt dizin boşluklu',
        is_dir: true,
        is_symlink: false,
        size: 0,
        permissions: 0o755,
        modified_unix: 1700000200,
      },
    ];
    const nestedEntries: RemoteFileEntry[] = [
      {
        name: 'dosya.log',
        path: '/şğıöüç klasör/alt dizin boşluklu/dosya.log',
        is_dir: false,
        is_symlink: false,
        size: 512,
        permissions: 0o640,
        modified_unix: 1700000300,
      },
    ];

    const permDenied: SolariusError = {
      kind: 'sftp_permission_denied',
      message: 'SFTP permission denied: /root',
    };

    const sftpListDir = vi.fn(async (_sftpId: string, path: string) => {
      if (path === '/') return ROOT_ENTRIES;
      if (path === '/şğıöüç klasör') return subEntries;
      if (path === '/şğıöüç klasör/alt dizin boşluklu') return nestedEntries;
      if (path === '/root') throw permDenied;
      return [];
    });

    let capturedProgressCb: ((p: TransferProgress) => void) | null = null;
    let resolveUpload!: (id: string) => void;
    const sftpUpload = vi.fn(
      (
        _sftpId: string,
        _localPath: string,
        _remotePath: string,
        onProgress: (p: TransferProgress) => void,
        transferId?: string,
      ) => {
        capturedProgressCb = onProgress;
        return new Promise<string>((resolve) => {
          resolveUpload = resolve;
          onProgress({
            transfer_id: transferId ?? 'fallback-id',
            direction: 'upload',
            bytes_transferred: 65536,
            total_bytes: 131072,
            done: false,
          });
        });
      },
    );

    const sftpCancelTransfer = vi.fn().mockResolvedValue(true);
    mockDialogOpen.mockResolvedValue('/tmp/rapor şğıöüç.bin');

    setIpcClient(
      createMockIpc({
        sftpListDir,
        sftpUpload,
        sftpCancelTransfer,
      }),
    );

    render(<SftpBrowser />);

    // Connect to host
    fireEvent.click(screen.getByRole('button', { name: /^connect$/i }));

    await waitFor(() => {
      expect(sftpListDir).toHaveBeenCalledWith('sftp-1', '/');
    });

    // Verify UTF-8 + spaces, symlink badge, and permission formatting
    expect(await screen.findByText('şğıöüç klasör')).toBeInTheDocument();
    expect(screen.getByText('notlarım şğıöüç.txt')).toBeInTheDocument();
    expect(screen.getByText('current-link')).toBeInTheDocument();
    expect(screen.getByText(/symlink/i)).toBeInTheDocument();
    expect(screen.getByText(/0644/)).toBeInTheDocument();

    // Navigate into UTF-8 + space folder
    fireEvent.click(screen.getByRole('button', { name: 'şğıöüç klasör' }));
    await waitFor(() => {
      expect(sftpListDir).toHaveBeenCalledWith('sftp-1', '/şğıöüç klasör');
    });
    expect(await screen.findByText('alt dizin boşluklu')).toBeInTheDocument();

    // Navigate deeper
    fireEvent.click(screen.getByRole('button', { name: 'alt dizin boşluklu' }));
    await waitFor(() => {
      expect(sftpListDir).toHaveBeenCalledWith('sftp-1', '/şğıöüç klasör/alt dizin boşluklu');
    });
    expect(await screen.findByText('dosya.log')).toBeInTheDocument();

    // Navigate back via breadcrumb without mangling segments
    const breadcrumbNav = screen.getByRole('navigation', { name: /breadcrumb/i });
    fireEvent.click(within(breadcrumbNav).getByRole('button', { name: 'şğıöüç klasör' }));
    await waitFor(() => {
      expect(sftpListDir).toHaveBeenLastCalledWith('sftp-1', '/şğıöüç klasör');
    });

    fireEvent.click(within(breadcrumbNav).getByRole('button', { name: '/' }));
    await waitFor(() => {
      expect(sftpListDir).toHaveBeenLastCalledWith('sftp-1', '/');
    });

    // Click /root -> triggers sftp_permission_denied toast WITHOUT clearing active session
    fireEvent.click(screen.getByRole('button', { name: 'root' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/permission denied/i);
    // Session & directory contents remain intact!
    expect(screen.getByText('notlarım şğıöüç.txt')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /disconnect/i })).toBeInTheDocument();

    // Start upload and trigger mid-flight Cancel
    fireEvent.click(screen.getByRole('button', { name: /upload/i }));
    await waitFor(() => {
      expect(sftpUpload).toHaveBeenCalledTimes(1);
    });
    const uploadedTransferId = sftpUpload.mock.calls[0][4];
    expect(typeof uploadedTransferId).toBe('string');
    expect(uploadedTransferId).toBeTruthy();
    expect(sftpUpload.mock.calls[0][1]).toBe('/tmp/rapor şğıöüç.bin');
    expect(sftpUpload.mock.calls[0][2]).toBe('/rapor şğıöüç.bin');

    expect(await screen.findByText('rapor şğıöüç.bin')).toBeInTheDocument();
    expect(screen.getByText(/50%/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /cancel transfer/i }));
    await waitFor(() => {
      expect(sftpCancelTransfer).toHaveBeenCalledWith(uploadedTransferId);
    });
    expect(await screen.findByText(/cancelled/i)).toBeInTheDocument();

    // Clean up unresolved promise
    await act(async () => {
      capturedProgressCb?.({
        transfer_id: uploadedTransferId!,
        direction: 'upload',
        bytes_transferred: 65536,
        total_bytes: 131072,
        done: false,
      });
      resolveUpload(uploadedTransferId!);
    });
  });

  it('supports TOFU host-key prompt approval and MITM mismatch alert during sftpOpen', async () => {
    const prompt: HostKeyPromptData = {
      request_id: 'req-sftp-1',
      host: '10.0.1.10',
      port: 22,
      key_type: 'ssh-ed25519',
      fingerprint_sha256: 'SHA256:sftp-test-fp',
    };

    let resolveOpen!: (id: string) => void;
    const sftpOpen = vi.fn((_hostId: string, onPrompt?: (p: HostKeyPromptData) => void) => {
      onPrompt?.(prompt);
      return new Promise<string>((resolve) => {
        resolveOpen = resolve;
      });
    });
    const sshAcceptHostKey = vi.fn().mockResolvedValue(undefined);
    const sftpListDir = vi.fn().mockResolvedValue([]);

    setIpcClient(createMockIpc({ sftpOpen, sshAcceptHostKey, sftpListDir }));

    const { unmount } = render(<SftpBrowser />);
    fireEvent.click(screen.getByRole('button', { name: /^connect$/i }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('SHA256:sftp-test-fp')).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: /trust & connect/i }));
    expect(sshAcceptHostKey).toHaveBeenCalledWith('req-sftp-1', true);

    await act(async () => {
      resolveOpen('sftp-2');
    });

    await waitFor(() => {
      expect(sftpListDir).toHaveBeenCalledWith('sftp-2', '/');
    });
    unmount();

    // Now test host_key_mismatch hard-block modal
    const mismatchErr: SolariusError = {
      kind: 'host_key_mismatch',
      message: 'host key mismatch: expected SHA256:old, actual SHA256:new',
    };
    setIpcClient(
      createMockIpc({
        sftpOpen: vi.fn().mockRejectedValue(mismatchErr),
      }),
    );

    render(<SftpBrowser />);
    fireEvent.click(screen.getByRole('button', { name: /^connect$/i }));

    const alertDialog = await screen.findByRole('alertdialog');
    expect(within(alertDialog).getByText(/host key mismatch/i)).toBeInTheDocument();
  });

  it('executes mkdir, rename, chmod validation & submit, delete, and download flows', async () => {
    const sftpListDir = vi.fn().mockResolvedValue(ROOT_ENTRIES);
    const sftpMkdir = vi.fn().mockResolvedValue(undefined);
    const sftpRename = vi.fn().mockResolvedValue(undefined);
    const sftpChmod = vi.fn().mockResolvedValue(undefined);
    const sftpDelete = vi.fn().mockResolvedValue(undefined);
    const sftpDownload = vi.fn(
      async (
        _sftpId: string,
        _remotePath: string,
        _localPath: string,
        onProgress: (p: TransferProgress) => void,
        transferId?: string,
      ) => {
        onProgress({
          transfer_id: transferId ?? 'dl-1',
          direction: 'download',
          bytes_transferred: 2048,
          total_bytes: 2048,
          done: true,
        });
        return transferId ?? 'dl-1';
      },
    );
    mockDialogSave.mockResolvedValue('/tmp/downloads/notlarım şğıöüç.txt');

    setIpcClient(
      createMockIpc({
        sftpListDir,
        sftpMkdir,
        sftpRename,
        sftpChmod,
        sftpDelete,
        sftpDownload,
      }),
    );

    render(<SftpBrowser />);
    fireEvent.click(screen.getByRole('button', { name: /^connect$/i }));
    await screen.findByText('notlarım şğıöüç.txt');

    // New Folder
    fireEvent.click(screen.getByRole('button', { name: /new folder/i }));
    const mkdirDialog = await screen.findByRole('dialog');
    fireEvent.change(within(mkdirDialog).getByLabelText(/folder name/i), {
      target: { value: 'yedekler' },
    });
    fireEvent.click(within(mkdirDialog).getByRole('button', { name: /create folder/i }));
    await waitFor(() => {
      expect(sftpMkdir).toHaveBeenCalledWith('sftp-1', '/yedekler');
    });

    // Rename file
    fireEvent.click(screen.getByRole('button', { name: /rename notlarım şğıöüç\.txt/i }));
    const renameDialog = await screen.findByRole('dialog');
    fireEvent.change(within(renameDialog).getByLabelText(/new name/i), {
      target: { value: 'güncel.txt' },
    });
    fireEvent.click(within(renameDialog).getByRole('button', { name: /^rename$/i }));
    await waitFor(() => {
      expect(sftpRename).toHaveBeenCalledWith('sftp-1', '/notlarım şğıöüç.txt', '/güncel.txt');
    });

    // Chmod with invalid octal first, then valid octal
    fireEvent.click(screen.getByRole('button', { name: /permissions notlarım şğıöüç\.txt/i }));
    const chmodDialog = await screen.findByRole('dialog');
    const modeInput = within(chmodDialog).getByLabelText(/octal mode/i);
    fireEvent.change(modeInput, { target: { value: '999' } });
    fireEvent.click(within(chmodDialog).getByRole('button', { name: /apply permissions/i }));
    expect(within(chmodDialog).getByText(/valid octal/i)).toBeInTheDocument();
    expect(sftpChmod).not.toHaveBeenCalled();

    fireEvent.change(modeInput, { target: { value: '0750' } });
    fireEvent.click(within(chmodDialog).getByRole('button', { name: /apply permissions/i }));
    await waitFor(() => {
      expect(sftpChmod).toHaveBeenCalledWith('sftp-1', '/notlarım şğıöüç.txt', 0o750);
    });

    // Delete confirmation
    fireEvent.click(screen.getByRole('button', { name: /delete notlarım şğıöüç\.txt/i }));
    const deleteDialog = await screen.findByRole('dialog');
    fireEvent.click(within(deleteDialog).getByRole('button', { name: /^delete$/i }));
    await waitFor(() => {
      expect(sftpDelete).toHaveBeenCalledWith('sftp-1', '/notlarım şğıöüç.txt');
    });

    // Download
    fireEvent.click(screen.getByRole('button', { name: /download notlarım şğıöüç\.txt/i }));
    await waitFor(() => {
      expect(mockDialogSave).toHaveBeenCalledWith({ defaultPath: 'notlarım şğıöüç.txt' });
      expect(sftpDownload).toHaveBeenCalledTimes(1);
    });
    expect(sftpDownload.mock.calls[0][1]).toBe('/notlarım şğıöüç.txt');
    expect(sftpDownload.mock.calls[0][2]).toBe('/tmp/downloads/notlarım şğıöüç.txt');
    expect(await screen.findByText(/completed/i)).toBeInTheDocument();
  });

  it('sorts table columns and closes active SFTP session on disconnect, host switch, and unmount', async () => {
    useVaultStore.setState({
      hosts: [
        makeHost({ id: 'host-1', label: 'prod-web' }),
        makeHost({ id: 'host-2', label: 'staging-api' }),
      ],
    });

    const sftpOpen = vi.fn().mockResolvedValue('sftp-1');
    const sftpListDir = vi.fn().mockResolvedValue(ROOT_ENTRIES);
    const sftpClose = vi.fn().mockResolvedValue(undefined);

    setIpcClient(createMockIpc({ sftpOpen, sftpListDir, sftpClose }));

    const { unmount } = render(<SftpBrowser />);

    // Connect to host-1
    fireEvent.click(screen.getByRole('button', { name: /^connect$/i }));
    await screen.findByText('notlarım şğıöüç.txt');

    // Toggle column sort on Size
    const sizeHeaderBtn = screen.getByRole('button', { name: /size/i });
    fireEvent.click(sizeHeaderBtn);
    expect(sizeHeaderBtn.closest('th')).toHaveAttribute('aria-sort', 'ascending');
    fireEvent.click(sizeHeaderBtn);
    expect(sizeHeaderBtn.closest('th')).toHaveAttribute('aria-sort', 'descending');

    // Switch host -> closes active session
    fireEvent.change(screen.getByLabelText(/host/i), { target: { value: 'host-2' } });
    await waitFor(() => {
      expect(sftpClose).toHaveBeenCalledWith('sftp-1');
    });

    // Reconnect and disconnect explicitly
    sftpOpen.mockResolvedValueOnce('sftp-2');
    fireEvent.click(screen.getByRole('button', { name: /^connect$/i }));
    await waitFor(() => {
      expect(sftpListDir).toHaveBeenCalledWith('sftp-2', '/');
    });

    fireEvent.click(screen.getByRole('button', { name: /disconnect/i }));
    await waitFor(() => {
      expect(sftpClose).toHaveBeenCalledWith('sftp-2');
    });
    expect(screen.getByRole('button', { name: /^connect$/i })).toBeInTheDocument();

    // Reconnect and unmount -> closes active session
    sftpOpen.mockResolvedValueOnce('sftp-3');
    fireEvent.click(screen.getByRole('button', { name: /^connect$/i }));
    await waitFor(() => {
      expect(sftpListDir).toHaveBeenCalledWith('sftp-3', '/');
    });

    unmount();
    expect(sftpClose).toHaveBeenCalledWith('sftp-3');
  });

  it('renders localized Turkish permission denied toast when locale is tr', async () => {
    await i18n.changeLanguage('tr');
    const sftpListDir = vi.fn(async (_sftpId: string, path: string) => {
      if (path === '/') return ROOT_ENTRIES;
      throw {
        kind: 'sftp_permission_denied',
        message: 'SFTP permission denied: /root',
      } satisfies SolariusError;
    });
    setIpcClient(createMockIpc({ sftpListDir }));

    render(<SftpBrowser />);
    fireEvent.click(screen.getByRole('button', { name: /^bağlan$/i }));
    await screen.findByText('root');

    fireEvent.click(screen.getByRole('button', { name: 'root' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('İzin reddedildi');
  });
});
