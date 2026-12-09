import { useState } from 'react';
import { Cpu, KeyRound, Pencil, Plus, ShieldCheck, Trash2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { SshKeySummary } from '../../lib/ipc';
import { useVaultStore } from '../../stores/vaultStore';
import { KeyModal } from './KeyModal';

/** Keychain management view displaying safe masked SSH key metadata and CRUD actions. */
export function KeychainView() {
  const { t } = useTranslation();
  const keys = useVaultStore((state) => state.keys);
  const vaultError = useVaultStore((state) => state.error);
  const clearError = useVaultStore((state) => state.clearError);
  const deleteKey = useVaultStore((state) => state.deleteKey);

  const [modalState, setModalState] = useState<{ open: boolean; key: SshKeySummary | null }>({
    open: false,
    key: null,
  });

  async function handleDeleteKey(keyId: string) {
    try {
      await deleteKey(keyId);
    } catch {
      // Error state is stored in vaultStore and surfaced in the alert banner.
    }
  }

  function renderMetadata(sshKey: SshKeySummary) {
    if (sshKey.kind.type === 'private_key') {
      return (
        <span className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-muted)] px-2 py-0.5 text-[11px] font-medium text-[var(--accent)]">
          {sshKey.kind.has_passphrase
            ? t('keychain.badges.passphraseProtected')
            : t('keychain.badges.noPassphrase')}
        </span>
      );
    }
    if (sshKey.kind.type === 'fido2_sk') {
      return (
        <div className="mt-1 space-y-0.5">
          <span className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-muted)] px-2 py-0.5 text-[11px] font-medium text-[var(--accent)]">
            {t('keychain.badges.hardwareKey')} · {sshKey.kind.rp_id}
          </span>
          <p className="font-mono text-xs text-[var(--text-secondary)] truncate">
            {sshKey.kind.public_key_openssh}
          </p>
        </div>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-muted)] px-2 py-0.5 text-[11px] font-medium text-[var(--accent)]">
        {t('keychain.badges.sshAgent')}
      </span>
    );
  }

  function renderIcon(sshKey: SshKeySummary) {
    if (sshKey.kind.type === 'fido2_sk') {
      return <ShieldCheck className="h-4 w-4 shrink-0 text-[var(--accent)]" aria-hidden="true" />;
    }
    if (sshKey.kind.type === 'agent') {
      return <Cpu className="h-4 w-4 shrink-0 text-[var(--accent)]" aria-hidden="true" />;
    }
    return <KeyRound className="h-4 w-4 shrink-0 text-[var(--accent)]" aria-hidden="true" />;
  }

  return (
    <div className="flex h-full flex-col p-6 overflow-y-auto">
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{t('keychain.title')}</h1>
          <p className="text-xs text-[var(--text-secondary)] mt-0.5">{t('keychain.subtitle')}</p>
        </div>

        <button
          type="button"
          onClick={() => setModalState({ open: true, key: null })}
          className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[var(--accent-hover)] cursor-pointer"
        >
          <Plus className="h-4 w-4" aria-hidden="true" />
          <span>{t('keychain.newKey')}</span>
        </button>
      </div>

      {vaultError && (
        <div
          role="alert"
          className="mb-4 flex items-center justify-between gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400"
        >
          <span>{vaultError}</span>
          <button
            type="button"
            onClick={clearError}
            aria-label={t('common.close')}
            className="rounded p-0.5 hover:bg-red-500/20 cursor-pointer"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      )}

      {keys.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-color)] p-8 text-center">
          <KeyRound className="mb-3 h-8 w-8 text-[var(--text-secondary)] opacity-60" aria-hidden="true" />
          <p className="text-sm text-[var(--text-secondary)]">{t('keychain.noKeys')}</p>
        </div>
      ) : (
        <div className="space-y-2.5">
          {keys.map((sshKey) => (
            <div
              key={sshKey.id}
              className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border-color)] bg-[var(--bg-secondary)] px-4 py-3"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  {renderIcon(sshKey)}
                  <span className="font-medium text-sm truncate">{sshKey.label}</span>
                  <span className="text-xs text-[var(--text-secondary)]">
                    {t(`keychain.kinds.${sshKey.kind.type}`)}
                  </span>
                </div>
                <div className="mt-1">{renderMetadata(sshKey)}</div>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => setModalState({ open: true, key: sshKey })}
                  aria-label={`${t('common.edit')} ${sshKey.label}`}
                  className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  <Pencil className="h-4 w-4" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => void handleDeleteKey(sshKey.id)}
                  aria-label={`${t('keychain.deleteKey')} ${sshKey.label}`}
                  className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-red-500/15 hover:text-red-400 cursor-pointer"
                >
                  <Trash2 className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {modalState.open && (
        <KeyModal
          sshKey={modalState.key}
          onClose={() => setModalState({ open: false, key: null })}
        />
      )}
    </div>
  );
}
