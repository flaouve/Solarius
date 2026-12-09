import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n';
import type { SolariusError, VaultStatus } from '../../lib/ipc';
import { useVaultStore, type VaultState } from '../../stores/vaultStore';
import { RecoveryKeyModal } from './RecoveryKeyModal';
import { VaultLockScreen } from './VaultLockScreen';

function makeStatus(overrides: Partial<VaultStatus> = {}): VaultStatus {
  return {
    exists: true,
    unlocked: false,
    fido2_enabled: false,
    fido2_keys: [],
    ...overrides,
  };
}

function resetVaultStore(overrides: Partial<VaultState> = {}): void {
  useVaultStore.setState({
    status: makeStatus(),
    hosts: [],
    groups: [],
    keys: [],
    loading: false,
    error: null,
    createVault: vi.fn().mockResolvedValue(undefined),
    unlockVault: vi.fn().mockResolvedValue(undefined),
    unlockWithRecovery: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  });
}

describe('VaultLockScreen', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('en');
    resetVaultStore();
  });

  it('renders first-run setup when vault does not exist, validates passwords, and calls createVault', async () => {
    const createVault = vi.fn().mockResolvedValue(undefined);
    resetVaultStore({
      status: makeStatus({ exists: false, unlocked: false }),
      createVault,
    });

    render(<VaultLockScreen />);

    expect(screen.getByRole('heading', { name: /create your vault/i })).toBeInTheDocument();

    // Empty password validation
    fireEvent.click(screen.getByRole('button', { name: /create vault/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/enter a master password/i);
    expect(createVault).not.toHaveBeenCalled();

    // Mismatched password validation
    fireEvent.change(screen.getByLabelText(/^master password$/i), {
      target: { value: 'correct-horse-battery' },
    });
    fireEvent.change(screen.getByLabelText(/confirm master password/i), {
      target: { value: 'different-password' },
    });
    fireEvent.click(screen.getByRole('button', { name: /create vault/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/passwords do not match/i);
    expect(createVault).not.toHaveBeenCalled();

    // Matching passwords submit createVault
    fireEvent.change(screen.getByLabelText(/confirm master password/i), {
      target: { value: 'correct-horse-battery' },
    });
    fireEvent.click(screen.getByRole('button', { name: /create vault/i }));

    await waitFor(() => {
      expect(createVault).toHaveBeenCalledWith('correct-horse-battery');
    });
  });

  it('shows FIDO2 touch prompt when vault requires hardware key and allows switching to recovery key', async () => {
    let resolveUnlock!: () => void;
    const unlockVault = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveUnlock = resolve;
        }),
    );
    const unlockWithRecovery = vi.fn().mockResolvedValue(undefined);

    resetVaultStore({
      status: makeStatus({
        exists: true,
        unlocked: false,
        fido2_enabled: true,
        fido2_keys: [{ id: 'key-1', label: 'YubiKey 5C' }],
      }),
      unlockVault,
      unlockWithRecovery,
    });

    render(<VaultLockScreen />);

    expect(screen.getByText(/hardware security key required/i)).toBeInTheDocument();
    expect(screen.getByText(/YubiKey 5C/i)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/master password/i), {
      target: { value: 'master-pass-123' },
    });
    fireEvent.click(screen.getByRole('button', { name: /^unlock$/i }));

    expect(await screen.findByText(/Touch your YubiKey\.\.\./i)).toBeInTheDocument();
    expect(unlockVault).toHaveBeenCalledWith('master-pass-123');

    await act(async () => {
      resolveUnlock();
    });

    // Switch to recovery key mode
    fireEvent.click(screen.getByRole('button', { name: /use recovery key/i }));

    const recoveryInput = screen.getByLabelText(/recovery key/i);
    fireEvent.change(recoveryInput, { target: { value: 'SOL-1234-ABCD-5678' } });
    fireEvent.click(screen.getByRole('button', { name: /unlock with recovery key/i }));

    await waitFor(() => {
      expect(unlockWithRecovery).toHaveBeenCalledWith('SOL-1234-ABCD-5678');
    });
  });

  it('displays distinct error messages for wrong password vs YubiKey failure', async () => {
    const wrongPasswordError: SolariusError = {
      kind: 'invalid_credentials',
      message: 'Decryption failed',
    };
    const yubikeyError: SolariusError = {
      kind: 'security_key_failed',
      message: 'FIDO2 assertion failed',
    };

    const unlockVault = vi
      .fn()
      .mockRejectedValueOnce(wrongPasswordError)
      .mockRejectedValueOnce(yubikeyError);

    resetVaultStore({
      status: makeStatus({
        exists: true,
        unlocked: false,
        fido2_enabled: true,
        fido2_keys: [{ id: 'key-1', label: 'YubiKey 5' }],
      }),
      unlockVault,
    });

    render(<VaultLockScreen />);

    // First attempt: wrong password
    fireEvent.change(screen.getByLabelText(/master password/i), {
      target: { value: 'wrong-pass' },
    });
    fireEvent.click(screen.getByRole('button', { name: /^unlock$/i }));

    const firstAlert = await screen.findByRole('alert');
    expect(firstAlert).toHaveTextContent(/incorrect master password/i);
    const wrongPasswordText = firstAlert.textContent;

    // Second attempt: YubiKey failure
    fireEvent.change(screen.getByLabelText(/master password/i), {
      target: { value: 'right-pass' },
    });
    fireEvent.click(screen.getByRole('button', { name: /^unlock$/i }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/security key/i);
    });
    const yubikeyErrorText = screen.getByRole('alert').textContent;
    expect(yubikeyErrorText).not.toEqual(wrongPasswordText);
  });
});

describe('RecoveryKeyModal', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('displays the SOL recovery key with a copy-once warning, copies it, and acknowledges close', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, {
      clipboard: { writeText },
    });
    const onClose = vi.fn();

    render(<RecoveryKeyModal recoveryKey="SOL-ABCD-EFGH-IJKL" onClose={onClose} />);

    expect(screen.getByText('SOL-ABCD-EFGH-IJKL')).toBeInTheDocument();
    expect(screen.getByText(/only be shown once/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /copy recovery key/i }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('SOL-ABCD-EFGH-IJKL');
    });
    expect(await screen.findByText(/copied/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /i have saved my recovery key/i }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
