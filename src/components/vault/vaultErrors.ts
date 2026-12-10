import type { TFunction } from 'i18next';
import { formatIpcError, isSolariusError, type SolariusErrorKind } from '../../lib/ipc';

const ERROR_KEY_MAP: Partial<Record<SolariusErrorKind, string>> = {
  security_key_required: 'vault.errors.securityKeyRequired',
  security_key_failed: 'vault.errors.securityKeyFailed',
  vault_already_exists: 'vault.errors.vaultAlreadyExists',
  vault_not_found: 'vault.errors.vaultNotFound',
  vault_format: 'vault.errors.vaultFormat',
};

/** Maps a vault IPC error to a localized, user-facing message. */
export function resolveVaultErrorMessage(
  err: unknown,
  t: TFunction,
  mode: 'password' | 'recovery' | 'setup' = 'password',
): string {
  if (isSolariusError(err)) {
    if (err.kind === 'invalid_credentials') {
      return mode === 'recovery'
        ? t('vault.errors.invalidRecoveryKey')
        : t('vault.errors.invalidCredentials');
    }
    const mappedKey = ERROR_KEY_MAP[err.kind];
    if (mappedKey) {
      return t(mappedKey);
    }
  }
  return formatIpcError(err);
}
