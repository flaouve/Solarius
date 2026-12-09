import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n';
import type { HostGroup, HostSummary, SshKeySummary } from '../../lib/ipc';
import { useVaultStore } from '../../stores/vaultStore';
import { useWorkspaceStore } from '../../stores/workspaceStore';
import { HostList } from './HostList';

const SAMPLE_GROUPS: HostGroup[] = [
  { id: 'grp-prod', name: 'Production', parent_id: null },
  { id: 'grp-staging', name: 'Staging', parent_id: null },
];

const SAMPLE_HOSTS: HostSummary[] = [
  {
    id: 'host-prod-api',
    group_id: 'grp-prod',
    label: 'prod-api',
    hostname: '10.0.1.10',
    port: 22,
    username: 'deploy',
    auth: { type: 'password', has_password: true },
    notes: 'Primary API server',
    tags: ['api', 'critical'],
  },
  {
    id: 'host-staging-db',
    group_id: 'grp-staging',
    label: 'staging-db',
    hostname: '10.0.2.25',
    port: 2222,
    username: 'postgres',
    auth: { type: 'none' },
    notes: '',
    tags: ['db'],
  },
];

const SAMPLE_KEYS: SshKeySummary[] = [];

describe('HostList', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('en');

    useVaultStore.setState({
      status: { exists: true, unlocked: true, fido2_enabled: false, fido2_keys: [] },
      hosts: SAMPLE_HOSTS,
      groups: SAMPLE_GROUPS,
      keys: SAMPLE_KEYS,
      loading: false,
      error: null,
    });

    useWorkspaceStore.setState({
      tabs: [],
      activeTabId: null,
    });
  });

  it('filters hosts by search query and opens terminal tab on Connect', () => {
    const openTabSpy = vi.spyOn(useWorkspaceStore.getState(), 'openTab');
    const onOpenTerminal = vi.fn();

    render(<HostList onOpenTerminal={onOpenTerminal} />);

    expect(screen.getByText('prod-api')).toBeInTheDocument();
    expect(screen.getByText('staging-db')).toBeInTheDocument();

    const searchInput = screen.getByPlaceholderText(/search hosts/i);
    fireEvent.change(searchInput, { target: { value: 'prod' } });

    expect(screen.getByText('prod-api')).toBeInTheDocument();
    expect(screen.queryByText('staging-db')).not.toBeInTheDocument();

    const connectButton = screen.getByRole('button', { name: /connect to prod-api/i });
    fireEvent.click(connectButton);

    expect(openTabSpy).toHaveBeenCalledTimes(1);
    expect(openTabSpy).toHaveBeenCalledWith('host-prod-api', 'prod-api');
    expect(onOpenTerminal).toHaveBeenCalledTimes(1);
  });

  it('guards against rapid double-click on Connect button', () => {
    const openTabSpy = vi.spyOn(useWorkspaceStore.getState(), 'openTab');

    render(<HostList />);

    const connectButton = screen.getByRole('button', { name: /connect to prod-api/i });
    fireEvent.click(connectButton);
    fireEvent.click(connectButton);

    expect(openTabSpy).toHaveBeenCalledTimes(1);
  });

  it('requires password when editing a password-authenticated host with blank password', () => {
    const upsertHostSpy = vi.spyOn(useVaultStore.getState(), 'upsertHost');

    render(<HostList />);

    fireEvent.click(screen.getByRole('button', { name: /edit prod-api/i }));
    fireEvent.click(screen.getByRole('button', { name: /^save$/i }));

    expect(screen.getByRole('alert')).toHaveTextContent(/password is required/i);
    expect(upsertHostSpy).not.toHaveBeenCalled();
  });

  it('renders cyclic groups safely without hiding hosts and excludes descendants in GroupModal', () => {
    useVaultStore.setState({
      groups: [
        { id: 'grp-a', name: 'Cycle A', parent_id: 'grp-b' },
        { id: 'grp-b', name: 'Cycle B', parent_id: 'grp-a' },
        { id: 'grp-c', name: 'Cycle Child', parent_id: 'grp-b' },
      ],
      hosts: [
        {
          id: 'host-in-cycle',
          group_id: 'grp-b',
          label: 'cycle-host',
          hostname: '10.0.3.3',
          port: 22,
          username: 'ops',
          auth: { type: 'none' },
          notes: '',
          tags: [],
        },
      ],
    });

    render(<HostList />);

    expect(screen.getByText('Cycle A')).toBeInTheDocument();
    expect(screen.getByText('Cycle B')).toBeInTheDocument();
    expect(screen.getByText('Cycle Child')).toBeInTheDocument();
    expect(screen.getByText('cycle-host')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /edit cycle a/i }));
    const parentSelect = screen.getByLabelText(/parent group/i);
    const optionTexts = Array.from(parentSelect.querySelectorAll('option')).map((o) => o.textContent);
    expect(optionTexts).not.toContain('Cycle A');
    expect(optionTexts).not.toContain('Cycle B');
    expect(optionTexts).not.toContain('Cycle Child');
  });
});
