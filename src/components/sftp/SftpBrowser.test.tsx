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
import { useSettingsStore } from '../../stores/settingsStore';
import { useVaultStore } from '../../stores/vaultStore';
import { useWorkspaceStore } from '../../stores/workspaceStore';
import { AppShell } from '../layout/AppShell';
import { SftpBrowser } from './SftpBrowser';
import {
  buildBreadcrumbs,
  joinRemotePath,
  normalizeRemotePath,
  parentRemoteDir,
} from './sftpUtils';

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
    vaultImportInitial: vi.fn(),
    sshConnect: vi.fn(),
    sshSendInput: vi.fn(),
    sshResize: vi.fn(),
    sshDisconnect: vi.fn(),
    metricsPollLocal: vi.fn().mockResolvedValue(null),
    metricsPollSsh: vi.fn().mockResolvedValue(null),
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
    localPtySpawn: vi.fn().mockResolvedValue('local-1'),
    localPtySendInput: vi.fn().mockResolvedValue(undefined),
    localPtyResize: vi.fn().mockResolvedValue(undefined),
    localPtyClose: vi.fn().mockResolvedValue(undefined),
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
    useSettingsStore.setState({
      theme: 'dark',
      language: 'en',
      fontFamily: "'JetBrains Mono', monospace",
      fontSize: 14,
      autoLockMinutes: 15,
    });
    useWorkspaceStore.setState({ tabs: [], activeTabId: null });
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

  it('normalizes remote POSIX paths with dot and dotdot segments across path helpers', () => {
    expect(normalizeRemotePath('/srv/../srv/rapor şğıöü/.')).toBe('/srv/rapor şğıöü');
    expect(normalizeRemotePath('/foo/bar/..')).toBe('/foo');
    expect(normalizeRemotePath('/foo/..')).toBe('/');
    expect(normalizeRemotePath('/../../..')).toBe('/');
    expect(normalizeRemotePath('///foo//./bar///')).toBe('/foo/bar');
    expect(parentRemoteDir('/foo/..')).toBe('/');
    expect(parentRemoteDir('/srv/../srv/rapor şğıöü/.')).toBe('/srv');
    expect(joinRemotePath('/srv/../srv/rapor şğıöü/.', '../rapor şğıöü/dosya.txt')).toBe(
      '/srv/rapor şğıöü/dosya.txt',
    );
    expect(buildBreadcrumbs('/foo/bar/..')).toEqual([
      { label: '/', path: '/' },
      { label: 'foo', path: '/foo' },
    ]);
    expect(buildBreadcrumbs('/srv/../srv/rapor şğıöü/.')).toEqual([
      { label: '/', path: '/' },
      { label: 'srv', path: '/srv' },
      { label: 'rapor şğıöü', path: '/srv/rapor şğıöü' },
    ]);
  });

  it('filters dot/dotdot and invalid entries from table and collapses unnormalized paths in breadcrumbs and parent navigation', async () => {
    const rootWithDots: RemoteFileEntry[] = [
      {
        name: '.',
        path: '/.',
        is_dir: true,
        is_symlink: false,
        size: 0,
        permissions: 0o40755,
        modified_unix: 1700000000,
      },
      {
        name: '..',
        path: '/..',
        is_dir: true,
        is_symlink: false,
        size: 0,
        permissions: 0o40755,
        modified_unix: 1700000000,
      },
      {
        name: '',
        path: '/',
        is_dir: false,
        is_symlink: false,
        size: 0,
        permissions: 0o100644,
        modified_unix: 1700000000,
      },
      {
        name: 'invalid/slash',
        path: '/invalid/slash',
        is_dir: false,
        is_symlink: false,
        size: 12,
        permissions: 0o100644,
        modified_unix: 1700000000,
      },
      {
        name: 'rapor şğıöü',
        path: '/srv/../srv/rapor şğıöü/.',
        is_dir: true,
        is_symlink: false,
        size: 0,
        permissions: 0o40755,
        modified_unix: 1700000000,
      },
      {
        name: 'valid.txt',
        path: '/valid.txt',
        is_dir: false,
        is_symlink: false,
        size: 42,
        permissions: 0o100644,
        modified_unix: 1700000000,
      },
    ];

    const subWithDots: RemoteFileEntry[] = [
      {
        name: '.',
        path: '/srv/rapor şğıöü/.',
        is_dir: true,
        is_symlink: false,
        size: 0,
        permissions: 0o40755,
        modified_unix: 1700000000,
      },
      {
        name: '..',
        path: '/srv/rapor şğıöü/..',
        is_dir: true,
        is_symlink: false,
        size: 0,
        permissions: 0o40755,
        modified_unix: 1700000000,
      },
      {
        name: 'ozet.csv',
        path: '/srv/../srv/rapor şğıöü/./ozet.csv',
        is_dir: false,
        is_symlink: false,
        size: 128,
        permissions: 0o100644,
        modified_unix: 1700000100,
      },
    ];

    const sftpListDir = vi.fn(async (_sftpId: string, path: string) => {
      if (path === '/') return rootWithDots;
      if (path === '/srv/rapor şğıöü') return subWithDots;
      if (path === '/srv') return [];
      return [];
    });

    setIpcClient(createMockIpc({ sftpListDir }));
    render(<SftpBrowser />);

    fireEvent.click(screen.getByRole('button', { name: /^connect$/i }));
    await screen.findByText('valid.txt');

    const table = screen.getByRole('table');
    expect(within(table).getAllByRole('row')).toHaveLength(3);
    expect(within(table).queryByRole('button', { name: '.' })).not.toBeInTheDocument();
    expect(within(table).queryByRole('button', { name: '..' })).not.toBeInTheDocument();
    expect(within(table).queryByRole('button', { name: /rename \./i })).not.toBeInTheDocument();
    expect(within(table).queryByRole('button', { name: /delete \.\./i })).not.toBeInTheDocument();
    expect(within(table).queryByText('invalid/slash')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'rapor şğıöü' }));
    await waitFor(() => {
      expect(sftpListDir).toHaveBeenCalledWith('sftp-1', '/srv/rapor şğıöü');
    });
    expect(await screen.findByText('ozet.csv')).toBeInTheDocument();

    const breadcrumbNav = screen.getByRole('navigation', { name: /breadcrumb/i });
    const crumbButtons = within(breadcrumbNav).getAllByRole('button');
    expect(crumbButtons.map((btn) => btn.textContent)).toEqual(['/', 'srv', 'rapor şğıöü']);

    fireEvent.click(screen.getByRole('button', { name: /up to parent directory/i }));
    await waitFor(() => {
      expect(sftpListDir).toHaveBeenLastCalledWith('sftp-1', '/srv');
    });
  });

  it('rejects dot and dotdot names in NewFolderModal and RenameModal', async () => {
    const sftpListDir = vi.fn().mockResolvedValue(ROOT_ENTRIES);
    const sftpMkdir = vi.fn().mockResolvedValue(undefined);
    const sftpRename = vi.fn().mockResolvedValue(undefined);

    setIpcClient(createMockIpc({ sftpListDir, sftpMkdir, sftpRename }));
    render(<SftpBrowser />);

    fireEvent.click(screen.getByRole('button', { name: /^connect$/i }));
    await screen.findByText('notlarım şğıöüç.txt');

    fireEvent.click(screen.getByRole('button', { name: /new folder/i }));
    const mkdirDialog = await screen.findByRole('dialog');
    const folderInput = within(mkdirDialog).getByLabelText(/folder name/i);

    fireEvent.change(folderInput, { target: { value: '.' } });
    fireEvent.click(within(mkdirDialog).getByRole('button', { name: /create folder/i }));
    expect(within(mkdirDialog).getByText(/cannot be '\.' or '\.\.'/i)).toBeInTheDocument();
    expect(sftpMkdir).not.toHaveBeenCalled();

    fireEvent.change(folderInput, { target: { value: ' .. ' } });
    fireEvent.click(within(mkdirDialog).getByRole('button', { name: /create folder/i }));
    expect(within(mkdirDialog).getByText(/cannot be '\.' or '\.\.'/i)).toBeInTheDocument();
    expect(sftpMkdir).not.toHaveBeenCalled();

    fireEvent.click(within(mkdirDialog).getByRole('button', { name: /cancel/i }));

    fireEvent.click(screen.getByRole('button', { name: /rename notlarım şğıöüç\.txt/i }));
    const renameDialog = await screen.findByRole('dialog');
    const renameInput = within(renameDialog).getByLabelText(/new name/i);

    fireEvent.change(renameInput, { target: { value: '.' } });
    fireEvent.click(within(renameDialog).getByRole('button', { name: /^rename$/i }));
    expect(within(renameDialog).getByText(/cannot be '\.' or '\.\.'/i)).toBeInTheDocument();
    expect(sftpRename).not.toHaveBeenCalled();

    fireEvent.change(renameInput, { target: { value: '..' } });
    fireEvent.click(within(renameDialog).getByRole('button', { name: /^rename$/i }));
    expect(within(renameDialog).getByText(/cannot be '\.' or '\.\.'/i)).toBeInTheDocument();
    expect(sftpRename).not.toHaveBeenCalled();
  });

  it('shows an error toast without unhandled rejection when native open or save dialogs reject', async () => {
    const sftpListDir = vi.fn().mockResolvedValue(ROOT_ENTRIES);
    const sftpUpload = vi.fn();
    const sftpDownload = vi.fn();

    mockDialogOpen.mockRejectedValueOnce(new Error('XDG portal open unavailable'));
    mockDialogSave.mockRejectedValueOnce(new Error('XDG portal save unavailable'));

    setIpcClient(createMockIpc({ sftpListDir, sftpUpload, sftpDownload }));
    render(<SftpBrowser />);

    fireEvent.click(screen.getByRole('button', { name: /^connect$/i }));
    await screen.findByText('notlarım şğıöüç.txt');

    fireEvent.click(screen.getByRole('button', { name: /upload/i }));
    const openAlert = await screen.findByRole('alert');
    expect(openAlert).toHaveTextContent('XDG portal open unavailable');
    expect(sftpUpload).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /download notlarım şğıöüç\.txt/i }));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('XDG portal save unavailable');
    });
    expect(sftpDownload).not.toHaveBeenCalled();
  });

  it('preserves completed status when sftpCancelTransfer returns false and cancels transferring item when it returns true', async () => {
    const sftpListDir = vi.fn().mockResolvedValue(ROOT_ENTRIES);

    const pendingUploads: Array<{
      transferId: string;
      onProgress: (p: TransferProgress) => void;
      resolve: (id: string) => void;
    }> = [];

    const sftpUpload = vi.fn(
      (
        _sftpId: string,
        _localPath: string,
        _remotePath: string,
        onProgress: (p: TransferProgress) => void,
        transferId?: string,
      ) => {
        const id = transferId ?? `tr-${pendingUploads.length + 1}`;
        onProgress({
          transfer_id: id,
          direction: 'upload',
          bytes_transferred: 50,
          total_bytes: 100,
          done: false,
        });
        return new Promise<string>((resolve) => {
          pendingUploads.push({ transferId: id, onProgress, resolve });
        });
      },
    );

    let resolveFirstCancel!: (cancelled: boolean) => void;
    const sftpCancelTransfer = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            resolveFirstCancel = resolve;
          }),
      )
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    mockDialogOpen
      .mockResolvedValueOnce('/tmp/race-complete.bin')
      .mockResolvedValueOnce('/tmp/false-cancel.bin')
      .mockResolvedValueOnce('/tmp/active-cancel.bin');

    setIpcClient(createMockIpc({ sftpListDir, sftpUpload, sftpCancelTransfer }));
    render(<SftpBrowser />);

    fireEvent.click(screen.getByRole('button', { name: /^connect$/i }));
    await screen.findByText('notlarım şğıöüç.txt');

    // First upload: cancel races with completion and backend returns false
    fireEvent.click(screen.getByRole('button', { name: /upload/i }));
    await screen.findByText('race-complete.bin');
    fireEvent.click(screen.getByRole('button', { name: /cancel transfer race-complete\.bin/i }));
    await waitFor(() => {
      expect(sftpCancelTransfer).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      const first = pendingUploads[0];
      first.onProgress({
        transfer_id: first.transferId,
        direction: 'upload',
        bytes_transferred: 100,
        total_bytes: 100,
        done: true,
      });
      first.resolve(first.transferId);
    });
    expect(
      await screen.findByRole('progressbar', { name: 'race-complete.bin Completed' }),
    ).toBeInTheDocument();

    await act(async () => {
      resolveFirstCancel(false);
    });
    expect(
      screen.getByRole('progressbar', { name: 'race-complete.bin Completed' }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('progressbar', { name: 'race-complete.bin Cancelled' }),
    ).not.toBeInTheDocument();

    // Second upload: sftpCancelTransfer returns false while transferring -> stays Transferring, then completes
    fireEvent.click(screen.getByRole('button', { name: /upload/i }));
    await screen.findByText('false-cancel.bin');
    fireEvent.click(screen.getByRole('button', { name: /cancel transfer false-cancel\.bin/i }));
    await waitFor(() => {
      expect(sftpCancelTransfer).toHaveBeenCalledTimes(2);
    });
    expect(
      screen.getByRole('progressbar', { name: 'false-cancel.bin Transferring' }),
    ).toBeInTheDocument();

    await act(async () => {
      const second = pendingUploads[1];
      second.onProgress({
        transfer_id: second.transferId,
        direction: 'upload',
        bytes_transferred: 100,
        total_bytes: 100,
        done: true,
      });
      second.resolve(second.transferId);
    });
    expect(
      await screen.findByRole('progressbar', { name: 'false-cancel.bin Completed' }),
    ).toBeInTheDocument();

    // Third upload: sftpCancelTransfer returns true -> transitions from Transferring to Cancelled
    fireEvent.click(screen.getByRole('button', { name: /upload/i }));
    await screen.findByText('active-cancel.bin');
    fireEvent.click(screen.getByRole('button', { name: /cancel transfer active-cancel\.bin/i }));
    await waitFor(() => {
      expect(sftpCancelTransfer).toHaveBeenCalledTimes(3);
    });
    expect(
      await screen.findByRole('progressbar', { name: 'active-cancel.bin Cancelled' }),
    ).toBeInTheDocument();

    await act(async () => {
      pendingUploads[2].resolve(pendingUploads[2].transferId);
    });
  });

  it('preserves mounted SftpBrowser session and active transfers across AppShell sidebar tab switches, and closes on AppShell unmount', async () => {
    const sftpOpen = vi.fn().mockResolvedValue('sftp-persist');
    const sftpListDir = vi.fn().mockResolvedValue(ROOT_ENTRIES);
    const sftpClose = vi.fn().mockResolvedValue(undefined);
    let resolveUpload!: (id: string) => void;
    const sftpUpload = vi.fn(
      (
        _sftpId: string,
        _localPath: string,
        _remotePath: string,
        onProgress: (p: TransferProgress) => void,
        transferId?: string,
      ) =>
        new Promise<string>((resolve) => {
          resolveUpload = resolve;
          onProgress({
            transfer_id: transferId ?? 'tr-persist',
            direction: 'upload',
            bytes_transferred: 32768,
            total_bytes: 65536,
            done: false,
          });
        }),
    );
    mockDialogOpen.mockResolvedValue('/tmp/keep-alive.bin');

    setIpcClient(createMockIpc({ sftpOpen, sftpListDir, sftpUpload, sftpClose }));

    const { unmount } = render(<AppShell />);
    const sidebar = screen.getByRole('complementary', { name: /primary navigation/i });

    // Navigate to SFTP
    fireEvent.click(within(sidebar).getByRole('button', { name: /^sftp$/i }));
    const sftpRegion = screen.getByRole('region', { name: /^sftp$/i });
    expect(sftpRegion).not.toHaveClass('hidden');

    fireEvent.click(within(sftpRegion).getByRole('button', { name: /^connect$/i }));
    await within(sftpRegion).findByText('notlarım şğıöüç.txt');

    // Start an in-flight upload
    fireEvent.click(within(sftpRegion).getByRole('button', { name: /upload/i }));
    await within(sftpRegion).findByText('keep-alive.bin');

    // Switch to Hosts via TitleBar -> SFTP stays mounted (hidden), sftpClose NOT called
    fireEvent.click(screen.getByRole('button', { name: /^hosts$/i }));
    expect(sftpRegion).toHaveClass('hidden');
    expect(sftpClose).not.toHaveBeenCalled();

    // Switch back to SFTP -> same session, directory entries, and in-flight transfer remain intact
    fireEvent.click(within(sidebar).getByRole('button', { name: /^sftp$/i }));
    expect(sftpRegion).not.toHaveClass('hidden');
    expect(sftpOpen).toHaveBeenCalledTimes(1);
    expect(sftpClose).not.toHaveBeenCalled();
    expect(within(sftpRegion).getByText('notlarım şğıöüç.txt')).toBeInTheDocument();
    expect(within(sftpRegion).getByText('keep-alive.bin')).toBeInTheDocument();
    expect(within(sftpRegion).getByRole('button', { name: /disconnect/i })).toBeInTheDocument();

    await act(async () => {
      resolveUpload('tr-persist');
    });

    // Unmounting AppShell (vault lock) closes the active SFTP session
    unmount();
    expect(sftpClose).toHaveBeenCalledWith('sftp-persist');
  });

  it('rejects pending TOFU prompt, clears HostKeyModal, and rejects stale callbacks on host switch and unmount', async () => {
    useVaultStore.setState({
      hosts: [
        makeHost({ id: 'host-1', label: 'prod-web' }),
        makeHost({ id: 'host-2', label: 'staging-api', hostname: '10.0.2.20' }),
      ],
    });

    let capturedOnPrompt1: ((p: HostKeyPromptData) => void) | undefined;
    let resolveOpen1!: (id: string) => void;
    let capturedOnPrompt2: ((p: HostKeyPromptData) => void) | undefined;

    const sftpOpen = vi
      .fn()
      .mockImplementationOnce((_hostId: string, onPrompt?: (p: HostKeyPromptData) => void) => {
        capturedOnPrompt1 = onPrompt;
        return new Promise<string>((resolve) => {
          resolveOpen1 = resolve;
        });
      })
      .mockImplementationOnce((_hostId: string, onPrompt?: (p: HostKeyPromptData) => void) => {
        capturedOnPrompt2 = onPrompt;
        return new Promise<string>(() => {});
      });

    const sshAcceptHostKey = vi.fn().mockResolvedValue(undefined);
    const sftpClose = vi.fn().mockResolvedValue(undefined);
    setIpcClient(createMockIpc({ sftpOpen, sshAcceptHostKey, sftpClose }));

    const { unmount } = render(<SftpBrowser />);

    // 1. Connect host-1 and trigger TOFU prompt
    fireEvent.click(screen.getByRole('button', { name: /^connect$/i }));
    await waitFor(() => {
      expect(sftpOpen).toHaveBeenCalledTimes(1);
    });
    act(() => {
      capturedOnPrompt1?.({
        request_id: 'req-switch-1',
        host: '10.0.1.10',
        port: 22,
        key_type: 'ssh-ed25519',
        fingerprint_sha256: 'SHA256:host1-fp',
      });
    });

    expect(await screen.findByRole('dialog')).toBeInTheDocument();

    // Switch host while TOFU modal is open -> rejects pending prompt and clears HostKeyModal
    fireEvent.change(screen.getByRole('combobox', { name: /host/i }), {
      target: { value: 'host-2' },
    });
    await waitFor(() => {
      expect(sshAcceptHostKey).toHaveBeenCalledWith('req-switch-1', false);
    });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Stale late callback for host-1 must immediately reject without reopening modal
    act(() => {
      capturedOnPrompt1?.({
        request_id: 'req-stale-switch',
        host: '10.0.1.10',
        port: 22,
        key_type: 'ssh-ed25519',
        fingerprint_sha256: 'SHA256:stale-fp',
      });
    });
    expect(sshAcceptHostKey).toHaveBeenCalledWith('req-stale-switch', false);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // If stale sftpOpen eventually resolves, it closes immediately
    await act(async () => {
      resolveOpen1('sftp-stale-1');
    });
    expect(sftpClose).toHaveBeenCalledWith('sftp-stale-1');

    // 2. Connect host-2, open TOFU prompt, then unmount -> rejects prompt and rejects stale callback
    fireEvent.click(screen.getByRole('button', { name: /^connect$/i }));
    await waitFor(() => {
      expect(sftpOpen).toHaveBeenCalledTimes(2);
    });
    act(() => {
      capturedOnPrompt2?.({
        request_id: 'req-unmount-2',
        host: '10.0.2.20',
        port: 22,
        key_type: 'ssh-ed25519',
        fingerprint_sha256: 'SHA256:host2-fp',
      });
    });
    expect(await screen.findByRole('dialog')).toBeInTheDocument();

    unmount();
    expect(sshAcceptHostKey).toHaveBeenCalledWith('req-unmount-2', false);

    act(() => {
      capturedOnPrompt2?.({
        request_id: 'req-stale-unmount',
        host: '10.0.2.20',
        port: 22,
        key_type: 'ssh-ed25519',
        fingerprint_sha256: 'SHA256:stale-unmount-fp',
      });
    });
    expect(sshAcceptHostKey).toHaveBeenCalledWith('req-stale-unmount', false);
  });

  it('sorts permissions column by masked mode bits (permissions & 0o7777) rather than raw S_IFMT bits', async () => {
    const entries: RemoteFileEntry[] = [
      {
        name: 'dir-0755',
        path: '/dir-0755',
        is_dir: true,
        is_symlink: false,
        size: 0,
        permissions: 0o040755,
        modified_unix: 1700000000,
      },
      {
        name: 'file-0600',
        path: '/file-0600',
        is_dir: false,
        is_symlink: false,
        size: 100,
        permissions: 0o100600,
        modified_unix: 1700000000,
      },
      {
        name: 'link-0777',
        path: '/link-0777',
        is_dir: false,
        is_symlink: true,
        size: 12,
        permissions: 0o120777,
        modified_unix: 1700000000,
      },
    ];

    setIpcClient(
      createMockIpc({
        sftpListDir: vi.fn().mockResolvedValue(entries),
      }),
    );

    render(<SftpBrowser />);
    fireEvent.click(screen.getByRole('button', { name: /^connect$/i }));
    await screen.findByText('file-0600');

    // Disable dirsFirst so entries compare purely by permissions
    const dirsFirstCheckbox = screen.getByRole('checkbox', { name: /directories first/i });
    fireEvent.click(dirsFirstCheckbox);
    expect(dirsFirstCheckbox).not.toBeChecked();

    // Sort ascending by Permissions: 0600 < 0755 < 0777
    const permBtn = screen.getByRole('button', { name: /^permissions$/i });
    fireEvent.click(permBtn);
    expect(permBtn.closest('th')).toHaveAttribute('aria-sort', 'ascending');

    const getRowNames = () => {
      const tbody = screen.getByRole('table').querySelector('tbody')!;
      return Array.from(tbody.querySelectorAll('tr')).map(
        (row) => row.querySelector('td')!.textContent?.replace(/Symlink$/i, '').trim(),
      );
    };

    expect(getRowNames()).toEqual(['file-0600', 'dir-0755', 'link-0777']);

    // Sort descending by Permissions: 0777 > 0755 > 0600
    fireEvent.click(permBtn);
    expect(permBtn.closest('th')).toHaveAttribute('aria-sort', 'descending');
    expect(getRowNames()).toEqual(['link-0777', 'dir-0755', 'file-0600']);
  });
});
