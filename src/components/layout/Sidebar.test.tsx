import { createEvent, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n';
import { resetIpcClient, setIpcClient, type HostGroup, type HostSummary, type SolariusIpc } from '../../lib/ipc';
import { useVaultStore } from '../../stores/vaultStore';
import { SOLARIUS_DND_MIME, useWorkspaceStore } from '../../stores/workspaceStore';
import { Sidebar } from './Sidebar';

function createMockIpc(overrides: Partial<SolariusIpc> = {}): SolariusIpc {
  return {
    appInfo: vi.fn(),
    vaultStatus: vi.fn(),
    vaultCreate: vi.fn(),
    vaultUnlock: vi.fn(),
    vaultUnlockRecovery: vi.fn(),
    vaultLock: vi.fn(),
    vaultEnrollFido2: vi.fn(),
    vaultListHosts: vi.fn().mockResolvedValue([]),
    vaultUpsertHost: vi.fn(),
    vaultDeleteHost: vi.fn().mockResolvedValue(undefined),
    vaultListGroups: vi.fn().mockResolvedValue([]),
    vaultUpsertGroup: vi.fn(),
    vaultDeleteGroup: vi.fn().mockResolvedValue(undefined),
    vaultListKeys: vi.fn().mockResolvedValue([]),
    vaultUpsertKey: vi.fn(),
    vaultDeleteKey: vi.fn().mockResolvedValue(undefined),
    vaultExport: vi.fn(),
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

const SAMPLE_GROUPS: HostGroup[] = [
  { id: 'grp-prod', name: 'Production', parent_id: null },
];

const SAMPLE_HOSTS: HostSummary[] = [
  {
    id: 'host-1',
    group_id: 'grp-prod',
    label: 'prod-api',
    hostname: '10.0.1.10',
    port: 22,
    username: 'deploy',
    auth: { type: 'none' },
    notes: '',
    tags: ['api'],
  },
  {
    id: 'host-2',
    group_id: null,
    label: 'staging-db',
    hostname: '10.0.2.20',
    port: 22,
    username: 'postgres',
    auth: { type: 'none' },
    notes: '',
    tags: ['db'],
  },
];

describe('Sidebar (Ashy Terminal tree)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('en');
    setIpcClient(createMockIpc());
    useVaultStore.setState({
      status: { exists: true, unlocked: true, fido2_enabled: false, fido2_keys: [] },
      hosts: SAMPLE_HOSTS,
      groups: SAMPLE_GROUPS,
      keys: [],
      loading: false,
      error: null,
    });
    useWorkspaceStore.setState({ tabs: [], activeTabId: null });
  });

  afterEach(() => {
    resetIpcClient();
  });

  it('renders top 5-icon bar, collapsible Group->Host tree, pinned Local Terminal, and bottom Search sessions input', () => {
    render(<Sidebar activeSection="terminal" onSelectSection={vi.fn()} />);

    // Top 5-icon bar: + Host, Folder + Group, Edit, SFTP, Delete
    expect(screen.getByRole('button', { name: /new host/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /new group/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^edit$/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /^sftp$/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^delete$/i })).toBeDisabled();

    // Pinned Local Terminal entry
    expect(screen.getByRole('button', { name: /local terminal/i })).toBeInTheDocument();

    // Collapsible Group -> Host tree
    expect(screen.getByText('Production')).toBeInTheDocument();
    expect(screen.getByText('prod-api')).toBeInTheDocument();
    expect(screen.getByText('staging-db')).toBeInTheDocument();

    // Bottom Search sessions... input
    expect(screen.getByPlaceholderText(/search sessions/i)).toBeInTheDocument();
  });

  it('collapses and expands groups and filters hosts via Search sessions input', () => {
    render(<Sidebar activeSection="terminal" onSelectSection={vi.fn()} />);

    // Collapse Production group
    fireEvent.click(screen.getByRole('button', { name: /production/i }));
    expect(screen.queryByText('prod-api')).not.toBeInTheDocument();

    // Expand Production group again
    fireEvent.click(screen.getByRole('button', { name: /production/i }));
    expect(screen.getByText('prod-api')).toBeInTheDocument();

    // Filter via Search sessions...
    const searchInput = screen.getByPlaceholderText(/search sessions/i);
    fireEvent.change(searchInput, { target: { value: 'staging' } });
    expect(screen.getByText('staging-db')).toBeInTheDocument();
    expect(screen.queryByText('prod-api')).not.toBeInTheDocument();
  });

  it('opens a local terminal tab when clicking pinned Local Terminal entry', () => {
    const onSelectSection = vi.fn();
    render(<Sidebar activeSection="hosts" onSelectSection={onSelectSection} />);

    fireEvent.click(screen.getByRole('button', { name: /local terminal/i }));

    const tabs = useWorkspaceStore.getState().tabs;
    expect(tabs).toHaveLength(1);
    expect(tabs[0].root.type).toBe('leaf');
    if (tabs[0].root.type === 'leaf') {
      expect(tabs[0].root.paneKind).toBe('local');
    }
    expect(onSelectSection).toHaveBeenCalledWith('terminal');
  });

  it('selects a host to enable Edit/Delete and deletes it via the top Delete icon', async () => {
    const vaultDeleteHost = vi.fn().mockResolvedValue(undefined);
    setIpcClient(createMockIpc({ vaultDeleteHost }));

    render(<Sidebar activeSection="terminal" onSelectSection={vi.fn()} />);

    fireEvent.click(screen.getByText('prod-api'));

    const editBtn = screen.getByRole('button', { name: /^edit$/i });
    const deleteBtn = screen.getByRole('button', { name: /^delete$/i });
    expect(editBtn).not.toBeDisabled();
    expect(deleteBtn).not.toBeDisabled();

    fireEvent.click(deleteBtn);

    await waitFor(() => {
      expect(vaultDeleteHost).toHaveBeenCalledWith('host-1');
    });
  });

  it('sets SOLARIUS_DND_MIME payload on dragStart for host entries and Local Terminal', () => {
    render(<Sidebar activeSection="terminal" onSelectSection={vi.fn()} />);

    const localBtn = screen.getByRole('button', { name: /local terminal/i });
    expect(localBtn).toHaveAttribute('draggable', 'true');

    const localSetData = vi.fn();
    const localDragStart = createEvent.dragStart(localBtn);
    Object.assign(localDragStart, {
      dataTransfer: { setData: localSetData, effectAllowed: '' },
    });
    fireEvent(localBtn, localDragStart);

    expect(localSetData).toHaveBeenCalledWith(
      SOLARIUS_DND_MIME,
      JSON.stringify({ paneKind: 'local', title: 'Local Terminal' }),
    );

    const hostRow = screen.getByText('prod-api').closest('[draggable="true"]');
    expect(hostRow).not.toBeNull();

    const hostSetData = vi.fn();
    const hostDragStart = createEvent.dragStart(hostRow!);
    Object.assign(hostDragStart, {
      dataTransfer: { setData: hostSetData, effectAllowed: '' },
    });
    fireEvent(hostRow!, hostDragStart);

    expect(hostSetData).toHaveBeenCalledWith(
      SOLARIUS_DND_MIME,
      JSON.stringify({ paneKind: 'ssh', hostId: 'host-1', title: 'prod-api' }),
    );
  });
});
