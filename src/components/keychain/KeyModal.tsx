import { type FormEvent, useId, useState } from 'react';
import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { formatIpcError, type SshKeyKindEntry, type SshKeySummary } from '../../lib/ipc';
import { generateId } from '../../lib/id';
import { useVaultStore } from '../../stores/vaultStore';

export interface KeyModalProps {
  sshKey?: SshKeySummary | null;
  onClose: () => void;
}

type KeyKind = SshKeyKindEntry['type'];

/** Modal for creating or editing an SSH key entry in the vault keychain. */
export function KeyModal({ sshKey, onClose }: KeyModalProps) {
  const { t } = useTranslation();
  const upsertKey = useVaultStore((state) => state.upsertKey);

  const [label, setLabel] = useState(sshKey?.label ?? '');
  const [kind, setKind] = useState<KeyKind>(sshKey?.kind.type ?? 'private_key');
  const [pemOrOpenssh, setPemOrOpenssh] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [keyHandleB64, setKeyHandleB64] = useState(
    sshKey?.kind.type === 'fido2_sk' ? sshKey.kind.key_handle_b64 : '',
  );
  const [publicKeyOpenssh, setPublicKeyOpenssh] = useState(
    sshKey?.kind.type === 'fido2_sk' ? sshKey.kind.public_key_openssh : '',
  );
  const [rpId, setRpId] = useState(sshKey?.kind.type === 'fido2_sk' ? sshKey.kind.rp_id : 'ssh:');
  const [application, setApplication] = useState(
    sshKey?.kind.type === 'fido2_sk' ? sshKey.kind.application : 'ssh:',
  );
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const labelId = useId();
  const kindId = useId();
  const pemId = useId();
  const passphraseId = useId();
  const publicKeyId = useId();
  const keyHandleId = useId();
  const rpIdFieldId = useId();
  const applicationId = useId();

  const isEditing = Boolean(sshKey);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setErrorMessage(null);

    const trimmedLabel = label.trim();
    if (!trimmedLabel) {
      setErrorMessage(t('keychain.errors.labelRequired'));
      return;
    }

    let kindEntry: SshKeyKindEntry;
    if (kind === 'private_key') {
      const trimmedPem = pemOrOpenssh.trim();
      if (!trimmedPem) {
        setErrorMessage(t('keychain.errors.pemRequired'));
        return;
      }
      kindEntry = {
        type: 'private_key',
        pem_or_openssh: trimmedPem,
        passphrase: passphrase.length > 0 ? passphrase : null,
      };
    } else if (kind === 'fido2_sk') {
      const trimmedPub = publicKeyOpenssh.trim();
      if (!trimmedPub) {
        setErrorMessage(t('keychain.errors.publicKeyRequired'));
        return;
      }
      kindEntry = {
        type: 'fido2_sk',
        key_handle_b64: keyHandleB64.trim(),
        public_key_openssh: trimmedPub,
        rp_id: rpId.trim() || 'ssh:',
        application: application.trim() || 'ssh:',
      };
    } else {
      kindEntry = { type: 'agent' };
    }

    setSubmitting(true);
    try {
      await upsertKey({
        id: sshKey?.id ?? generateId(),
        label: trimmedLabel,
        kind: kindEntry,
        created_at_utc: sshKey?.created_at_utc ?? new Date().toISOString(),
      });
      onClose();
    } catch (err) {
      setErrorMessage(formatIpcError(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="key-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 overflow-y-auto"
    >
      <div className="w-full max-w-lg rounded-xl border border-[var(--border-color)] bg-[var(--bg-secondary)] p-6 shadow-2xl my-auto">
        <div className="mb-4 flex items-center justify-between">
          <h2 id="key-modal-title" className="text-lg font-semibold tracking-tight">
            {isEditing ? t('keychain.editKey') : t('keychain.newKey')}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('common.close')}
            className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-3.5" noValidate>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor={labelId} className="block text-xs font-medium mb-1 opacity-90">
                {t('keychain.fields.label')}
              </label>
              <input
                id={labelId}
                type="text"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder={t('keychain.fields.labelPlaceholder')}
                disabled={submitting}
                className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 py-2 text-sm focus:border-[var(--accent)] focus:outline-none"
              />
            </div>

            <div>
              <label htmlFor={kindId} className="block text-xs font-medium mb-1 opacity-90">
                {t('keychain.fields.kind')}
              </label>
              <select
                id={kindId}
                value={kind}
                onChange={(e) => setKind(e.target.value as KeyKind)}
                disabled={submitting}
                className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 py-2 text-sm focus:border-[var(--accent)] focus:outline-none"
              >
                <option value="private_key">{t('keychain.kinds.private_key')}</option>
                <option value="fido2_sk">{t('keychain.kinds.fido2_sk')}</option>
                <option value="agent">{t('keychain.kinds.agent')}</option>
              </select>
            </div>
          </div>

          {kind === 'private_key' && (
            <>
              <div>
                <label htmlFor={pemId} className="block text-xs font-medium mb-1 opacity-90">
                  {t('keychain.fields.privateKeyPem')}
                </label>
                <textarea
                  id={pemId}
                  rows={5}
                  value={pemOrOpenssh}
                  onChange={(e) => setPemOrOpenssh(e.target.value)}
                  placeholder={t('keychain.fields.privateKeyPlaceholder')}
                  disabled={submitting}
                  className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 py-2 font-mono text-xs focus:border-[var(--accent)] focus:outline-none"
                />
              </div>

              <div>
                <label htmlFor={passphraseId} className="block text-xs font-medium mb-1 opacity-90">
                  {t('keychain.fields.passphrase')}
                </label>
                <input
                  id={passphraseId}
                  type="password"
                  autoComplete="new-password"
                  value={passphrase}
                  onChange={(e) => setPassphrase(e.target.value)}
                  placeholder={t('keychain.fields.passphrasePlaceholder')}
                  disabled={submitting}
                  className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 py-2 text-sm focus:border-[var(--accent)] focus:outline-none"
                />
              </div>
            </>
          )}

          {kind === 'fido2_sk' && (
            <>
              <div>
                <label htmlFor={publicKeyId} className="block text-xs font-medium mb-1 opacity-90">
                  {t('keychain.fields.publicKey')}
                </label>
                <input
                  id={publicKeyId}
                  type="text"
                  value={publicKeyOpenssh}
                  onChange={(e) => setPublicKeyOpenssh(e.target.value)}
                  placeholder={t('keychain.fields.publicKeyPlaceholder')}
                  disabled={submitting}
                  className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 py-2 font-mono text-xs focus:border-[var(--accent)] focus:outline-none"
                />
              </div>

              <div>
                <label htmlFor={keyHandleId} className="block text-xs font-medium mb-1 opacity-90">
                  {t('keychain.fields.keyHandle')}
                </label>
                <input
                  id={keyHandleId}
                  type="text"
                  value={keyHandleB64}
                  onChange={(e) => setKeyHandleB64(e.target.value)}
                  disabled={submitting}
                  className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 py-2 font-mono text-xs focus:border-[var(--accent)] focus:outline-none"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor={rpIdFieldId} className="block text-xs font-medium mb-1 opacity-90">
                    {t('keychain.fields.rpId')}
                  </label>
                  <input
                    id={rpIdFieldId}
                    type="text"
                    value={rpId}
                    onChange={(e) => setRpId(e.target.value)}
                    disabled={submitting}
                    className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 py-2 font-mono text-xs focus:border-[var(--accent)] focus:outline-none"
                  />
                </div>

                <div>
                  <label htmlFor={applicationId} className="block text-xs font-medium mb-1 opacity-90">
                    {t('keychain.fields.application')}
                  </label>
                  <input
                    id={applicationId}
                    type="text"
                    value={application}
                    onChange={(e) => setApplication(e.target.value)}
                    disabled={submitting}
                    className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 py-2 font-mono text-xs focus:border-[var(--accent)] focus:outline-none"
                  />
                </div>
              </div>
            </>
          )}

          {errorMessage && (
            <div
              role="alert"
              className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400"
            >
              {errorMessage}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              className="rounded-lg border border-[var(--border-color)] px-4 py-2 text-sm font-medium hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              {t('common.cancel')}
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-semibold text-white hover:bg-[var(--accent-hover)] disabled:opacity-50 cursor-pointer"
            >
              {submitting ? t('common.saving') : t('common.save')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
