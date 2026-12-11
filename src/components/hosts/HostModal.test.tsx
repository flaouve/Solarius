import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../../i18n';
import type { HostSummary } from '../../lib/ipc';
import { useVaultStore } from '../../stores/vaultStore';
import { HostModal } from './HostModal';

const HOST: HostSummary = {
  id: 'h1', group_id: null, label: 'H', hostname: 'x', port: 22, username: 'u',
  auth: { type: 'none' }, notes: '', tags: [], metrics_url: 'http://x:9100/metrics',
};

describe('HostModal metrics_url', () => {
  const upsertHost = vi.fn();
  beforeEach(() => {
    upsertHost.mockReset().mockResolvedValue(HOST);
    useVaultStore.setState({ groups: [], keys: [], upsertHost });
  });

  it('prefills, trims, and submits metrics_url', async () => {
    render(<HostModal host={HOST} onClose={() => {}} />);
    const input = screen.getByLabelText(/Metrics URL/i) as HTMLInputElement;
    expect(input.value).toBe('http://x:9100/metrics');
    fireEvent.change(input, { target: { value: '  http://y:9100/metrics  ' } });
    fireEvent.click(screen.getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(upsertHost).toHaveBeenCalled());
    expect(upsertHost.mock.calls[0][0].metrics_url).toBe('http://y:9100/metrics');
  });

  it('submits null when empty', async () => {
    render(<HostModal host={HOST} onClose={() => {}} />);
    fireEvent.change(screen.getByLabelText(/Metrics URL/i), { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(upsertHost).toHaveBeenCalled());
    expect(upsertHost.mock.calls[0][0].metrics_url).toBeNull();
  });
});
