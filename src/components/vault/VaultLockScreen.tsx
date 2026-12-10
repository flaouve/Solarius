import { open } from '@tauri-apps/plugin-dialog';
import { type FormEvent, useId, useState } from 'react';
import { FolderOpen, KeyRound, Lock, Upload } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useVaultStore } from '../../stores/vaultStore';
import { VaultSetupModal } from './VaultSetupModal';
import { resolveVaultErrorMessage } from './vaultErrors';

type UnlockMode = 'password' | 'recovery';
type FirstRunMode = 'create' | 'import';

const SOLARIUS_FILTERS = [{ name: 'Solarius Vault', extensions: ['solarius'] }];

/** Renders first-run vault setup or the locked-vault unlock screen (password, FIDO2, recovery). */
export function VaultLockScreen() {
  const { t } = useTranslation();
  const status = useVaultStore((state) => state.status);
  const importInitialVault = useVaultStore((state) => state.importInitialVault);
  const unlockVault = useVaultStore((state) => state.unlockVault);
  const unlockWithRecovery = useVaultStore((state) => state.unlockWithRecovery);

  const [firstRunMode, setFirstRunMode] = useState<FirstRunMode>('create');
  const [importSourcePath, setImportSourcePath] = useState<string | null>(null);
  const [importCredMode, setImportCredMode] = useState<UnlockMode>('password');
  const [importPassword, setImportPassword] = useState('');
  const [importRecoveryKey, setImportRecoveryKey] = useState('');
  const [importPicking, setImportPicking] = useState(false);

  const [mode, setMode] = useState<UnlockMode>('password');
  const [password, setPassword] = useState('');
  const [recoveryKey, setRecoveryKey] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const inputId = useId();
  const importInputId = useId();

  if (status === null) {
    return (
      <main className="min-h-full flex items-center justify-center p-6 bg-[var(--bg-primary)] text-[var(--text-primary)]">
        <p className="text-sm opacity-75">{t('vault.loading')}</p>
      </main>
    );
  }

  async function handlePickImportFile() {
    if (submitting || importPicking) {
      return;
    }
    setImportPicking(true);
    try {
      const selected = await open({
        multiple: false,
        filters: SOLARIUS_FILTERS,
      });
      if (typeof selected === 'string' && selected.length > 0) {
        setImportSourcePath(selected);
        setErrorMessage(null);
      }
    } catch (err) {
      setErrorMessage(resolveVaultErrorMessage(err, t, importCredMode));
    } finally {
      setImportPicking(false);
    }
  }

  async function handleImportSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setErrorMessage(null);

    if (!importSourcePath) {
      setErrorMessage(t('vault.errors.sourceFileRequired'));
      return;
    }

    if (importCredMode === 'password') {
      if (importPassword.length === 0) {
        setErrorMessage(t('vault.errors.passwordRequired'));
        return;
      }
      setSubmitting(true);
      try {
        await importInitialVault(importSourcePath, importPassword);
      } catch (err) {
        setErrorMessage(resolveVaultErrorMessage(err, t, 'password'));
      } finally {
        setSubmitting(false);
      }
      return;
    }

    const trimmedKey = importRecoveryKey.trim();
    if (trimmedKey.length === 0) {
      setErrorMessage(t('vault.errors.recoveryRequired'));
      return;
    }
    setSubmitting(true);
    try {
      await importInitialVault(importSourcePath, '', trimmedKey);
    } catch (err) {
      setErrorMessage(resolveVaultErrorMessage(err, t, 'recovery'));
    } finally {
      setSubmitting(false);
    }
  }

  if (!status.exists) {
    return (
      <main className="min-h-full flex items-center justify-center p-6 bg-[var(--bg-primary)] text-[var(--text-primary)]">
        <section className="w-full max-w-md rounded-xl border border-slate-500/20 bg-[var(--bg-secondary)] p-8 shadow-lg">
          <div
            role="tablist"
            aria-label={t('vault.setup.title')}
            className="grid grid-cols-2 gap-1 rounded-lg border border-slate-500/20 bg-[var(--bg-primary)] p-1 mb-6"
          >
            <button
              type="button"
              role="tab"
              aria-selected={firstRunMode === 'create'}
              disabled={submitting || importPicking}
              onClick={() => {
                setFirstRunMode('create');
                setErrorMessage(null);
              }}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                firstRunMode === 'create'
                  ? 'bg-[var(--accent)] text-white'
                  : 'opacity-75 hover:opacity-100'
              }`}
            >
              {t('vault.setup.tabCreate')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={firstRunMode === 'import'}
              disabled={submitting || importPicking}
              onClick={() => {
                setFirstRunMode('import');
                setErrorMessage(null);
              }}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                firstRunMode === 'import'
                  ? 'bg-[var(--accent)] text-white'
                  : 'opacity-75 hover:opacity-100'
              }`}
            >
              {t('vault.setup.tabImport')}
            </button>
          </div>

          {firstRunMode === 'create' ? (
            <VaultSetupModal embedded />
          ) : (
            <div>
              <div className="flex items-center gap-3 mb-4">
                <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-[var(--accent)]/15 text-[var(--accent)]">
                  <Upload className="h-5 w-5" aria-hidden="true" />
                </div>
                <div>
                  <h1 className="text-xl font-semibold tracking-tight">
                    {t('vault.setup.importTitle')}
                  </h1>
                  <p className="text-xs opacity-75">{t('app.name')}</p>
                </div>
              </div>

              <p className="text-sm opacity-80 mb-5">{t('vault.setup.importSubtitle')}</p>

              <form onSubmit={handleImportSubmit} className="space-y-4" noValidate>
                <div>
                  <span className="block text-xs font-medium mb-1.5 opacity-90">
                    {t('vault.setup.fileLabel')}
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={handlePickImportFile}
                      disabled={submitting || importPicking}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-500/30 bg-[var(--bg-primary)] px-3 py-2 text-xs font-medium hover:border-[var(--accent)] cursor-pointer disabled:opacity-50"
                    >
                      <FolderOpen className="h-4 w-4" aria-hidden="true" />
                      <span>{t('vault.setup.chooseFile')}</span>
                    </button>
                    <span className="truncate text-xs opacity-75" title={importSourcePath ?? undefined}>
                      {importSourcePath ?? t('vault.setup.noFileSelected')}
                    </span>
                  </div>
                </div>

                {importCredMode === 'recovery' ? (
                  <div>
                    <label
                      htmlFor={importInputId}
                      className="block text-xs font-medium mb-1.5 opacity-90"
                    >
                      {t('vault.unlock.recoveryLabel')}
                    </label>
                    <input
                      id={importInputId}
                      type="text"
                      autoComplete="off"
                      value={importRecoveryKey}
                      onChange={(e) => setImportRecoveryKey(e.target.value)}
                      placeholder={t('vault.unlock.recoveryPlaceholder')}
                      disabled={submitting}
                      className="w-full rounded-lg border border-slate-500/30 bg-[var(--bg-primary)] px-3 py-2 font-mono text-sm focus:border-[var(--accent)] focus:outline-none"
                    />
                  </div>
                ) : (
                  <div>
                    <label
                      htmlFor={importInputId}
                      className="block text-xs font-medium mb-1.5 opacity-90"
                    >
                      {t('vault.unlock.passwordLabel')}
                    </label>
                    <input
                      id={importInputId}
                      type="password"
                      autoComplete="current-password"
                      value={importPassword}
                      onChange={(e) => setImportPassword(e.target.value)}
                      placeholder={t('vault.unlock.passwordPlaceholder')}
                      disabled={submitting}
                      className="w-full rounded-lg border border-slate-500/30 bg-[var(--bg-primary)] px-3 py-2 text-sm focus:border-[var(--accent)] focus:outline-none"
                    />
                  </div>
                )}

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
                  {submitting ? t('vault.setup.importing') : t('vault.setup.importSubmit')}
                </button>
              </form>

              <div className="mt-4 pt-4 border-t border-slate-500/20 text-center">
                <button
                  type="button"
                  onClick={() => {
                    setImportCredMode(importCredMode === 'recovery' ? 'password' : 'recovery');
                    setErrorMessage(null);
                  }}
                  disabled={submitting}
                  className="text-xs text-[var(--accent)] hover:underline cursor-pointer"
                >
                  {importCredMode === 'recovery'
                    ? t('vault.unlock.useMasterPassword')
                    : t('vault.unlock.useRecoveryKey')}
                </button>
              </div>
            </div>
          )}
        </section>
      </main>
    );
  }

  function switchMode(nextMode: UnlockMode) {
    setMode(nextMode);
    setErrorMessage(null);
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setErrorMessage(null);

    if (mode === 'password') {
      if (password.length === 0) {
        setErrorMessage(t('vault.errors.passwordRequired'));
        return;
      }
      setSubmitting(true);
      try {
        await unlockVault(password);
      } catch (err) {
        setErrorMessage(resolveVaultErrorMessage(err, t, 'password'));
      } finally {
        setSubmitting(false);
      }
      return;
    }

    const trimmedKey = recoveryKey.trim();
    if (trimmedKey.length === 0) {
      setErrorMessage(t('vault.errors.recoveryRequired'));
      return;
    }
    setSubmitting(true);
    try {
      await unlockWithRecovery(trimmedKey);
    } catch (err) {
      setErrorMessage(resolveVaultErrorMessage(err, t, 'recovery'));
    } finally {
      setSubmitting(false);
    }
  }

  const isRecoveryMode = mode === 'recovery';
  const showFido2Prompt = !isRecoveryMode && status.fido2_enabled && submitting;

  return (
    <main className="min-h-full flex items-center justify-center p-6 bg-[var(--bg-primary)] text-[var(--text-primary)]">
      <section className="w-full max-w-md rounded-xl border border-slate-500/20 bg-[var(--bg-secondary)] p-8 shadow-lg">
        <div className="flex items-center gap-3 mb-4">
          <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-[var(--accent)]/15 text-[var(--accent)]">
            {isRecoveryMode ? (
              <KeyRound className="h-5 w-5" aria-hidden="true" />
            ) : (
              <Lock className="h-5 w-5" aria-hidden="true" />
            )}
          </div>
          <div>
            <h1 className="text-xl font-semibold tracking-tight">
              {isRecoveryMode ? t('vault.unlock.recoveryTitle') : t('vault.unlock.title')}
            </h1>
            <p className="text-xs opacity-75">{t('app.name')}</p>
          </div>
        </div>

        <p className="text-sm opacity-80 mb-5">
          {isRecoveryMode ? t('vault.unlock.recoverySubtitle') : t('vault.unlock.subtitle')}
        </p>

        {!isRecoveryMode && status.fido2_enabled && (
          <div className="mb-4 rounded-lg border border-[var(--accent)]/30 bg-[var(--accent)]/10 px-3 py-2.5 text-xs">
            <div className="flex items-center gap-2 font-medium text-[var(--accent)]">
              <KeyRound className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{t('vault.unlock.fido2Required')}</span>
            </div>
            {status.fido2_keys.length > 0 && (
              <p className="mt-1 opacity-80">
                {status.fido2_keys.map((key) => key.label).join(', ')}
              </p>
            )}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4" noValidate>
          {isRecoveryMode ? (
            <div>
              <label htmlFor={inputId} className="block text-xs font-medium mb-1.5 opacity-90">
                {t('vault.unlock.recoveryLabel')}
              </label>
              <input
                id={inputId}
                type="text"
                autoComplete="off"
                value={recoveryKey}
                onChange={(e) => setRecoveryKey(e.target.value)}
                placeholder={t('vault.unlock.recoveryPlaceholder')}
                disabled={submitting}
                className="w-full rounded-lg border border-slate-500/30 bg-[var(--bg-primary)] px-3 py-2 font-mono text-sm focus:border-[var(--accent)] focus:outline-none"
              />
            </div>
          ) : (
            <div>
              <label htmlFor={inputId} className="block text-xs font-medium mb-1.5 opacity-90">
                {t('vault.unlock.passwordLabel')}
              </label>
              <input
                id={inputId}
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={t('vault.unlock.passwordPlaceholder')}
                disabled={submitting}
                className="w-full rounded-lg border border-slate-500/30 bg-[var(--bg-primary)] px-3 py-2 text-sm focus:border-[var(--accent)] focus:outline-none"
              />
            </div>
          )}

          {showFido2Prompt && (
            <div
              role="status"
              className="rounded-lg border border-[var(--accent)]/40 bg-[var(--accent)]/15 px-3 py-2 text-xs font-medium text-[var(--accent)] animate-pulse"
            >
              {t('vault.unlock.touchSecurityKey')}
            </div>
          )}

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
            {submitting
              ? t('vault.unlock.unlocking')
              : isRecoveryMode
                ? t('vault.unlock.recoverySubmit')
                : t('vault.unlock.submit')}
          </button>
        </form>

        <div className="mt-4 pt-4 border-t border-slate-500/20 text-center">
          {isRecoveryMode ? (
            <button
              type="button"
              onClick={() => switchMode('password')}
              disabled={submitting}
              className="text-xs text-[var(--accent)] hover:underline cursor-pointer"
            >
              {t('vault.unlock.useMasterPassword')}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => switchMode('recovery')}
              disabled={submitting}
              className="text-xs text-[var(--accent)] hover:underline cursor-pointer"
            >
              {t('vault.unlock.useRecoveryKey')}
            </button>
          )}
        </div>
      </section>
    </main>
  );
}
