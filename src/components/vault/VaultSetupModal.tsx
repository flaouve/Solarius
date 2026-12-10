import { type FormEvent, useId, useState } from 'react';
import { ShieldPlus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useVaultStore } from '../../stores/vaultStore';
import { resolveVaultErrorMessage } from './vaultErrors';

export interface VaultSetupModalProps {
  onCreated?: () => void;
  embedded?: boolean;
}

/** First-run modal for creating an encrypted vault with a master password. */
export function VaultSetupModal({ onCreated, embedded = false }: VaultSetupModalProps) {
  const { t } = useTranslation();
  const createVault = useVaultStore((state) => state.createVault);

  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const passwordId = useId();
  const confirmId = useId();

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setErrorMessage(null);

    if (password.length === 0) {
      setErrorMessage(t('vault.errors.passwordRequired'));
      return;
    }

    if (password !== confirmPassword) {
      setErrorMessage(t('vault.errors.passwordMismatch'));
      return;
    }

    setSubmitting(true);
    try {
      await createVault(password);
      onCreated?.();
    } catch (err) {
      setErrorMessage(resolveVaultErrorMessage(err, t, 'setup'));
    } finally {
      setSubmitting(false);
    }
  }

  const content = (
    <>
      <div className="flex items-center gap-3 mb-4">
        <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-[var(--accent)]/15 text-[var(--accent)]">
          <ShieldPlus className="h-5 w-5" aria-hidden="true" />
        </div>
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{t('vault.setup.title')}</h1>
          <p className="text-xs opacity-75">{t('app.name')}</p>
        </div>
      </div>

      <p className="text-sm opacity-80 mb-6">{t('vault.setup.subtitle')}</p>

      <form onSubmit={handleSubmit} className="space-y-4" noValidate>
        <div>
          <label htmlFor={passwordId} className="block text-xs font-medium mb-1.5 opacity-90">
            {t('vault.setup.passwordLabel')}
          </label>
          <input
            id={passwordId}
            type="password"
            autoComplete="new-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder={t('vault.setup.passwordPlaceholder')}
            disabled={submitting}
            className="w-full rounded-lg border border-slate-500/30 bg-[var(--bg-primary)] px-3 py-2 text-sm focus:border-[var(--accent)] focus:outline-none"
          />
        </div>

        <div>
          <label htmlFor={confirmId} className="block text-xs font-medium mb-1.5 opacity-90">
            {t('vault.setup.confirmLabel')}
          </label>
          <input
            id={confirmId}
            type="password"
            autoComplete="new-password"
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
            placeholder={t('vault.setup.confirmPlaceholder')}
            disabled={submitting}
            className="w-full rounded-lg border border-slate-500/30 bg-[var(--bg-primary)] px-3 py-2 text-sm focus:border-[var(--accent)] focus:outline-none"
          />
        </div>

        {errorMessage && (
          <div
            role="alert"
            className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400"
          >
            {errorMessage}
          </div>
        )}

        <button
          type="submit"
          disabled={submitting}
          className="w-full rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-50 cursor-pointer"
        >
          {submitting ? t('vault.setup.creating') : t('vault.setup.submit')}
        </button>
      </form>
    </>
  );

  if (embedded) {
    return content;
  }

  return (
    <section className="w-full max-w-md rounded-xl border border-slate-500/20 bg-[var(--bg-secondary)] p-8 shadow-lg">
      {content}
    </section>
  );
}
