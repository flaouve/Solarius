import { open, save } from '@tauri-apps/plugin-dialog';
import { type FormEvent, useEffect, useId, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileArchive,
  FolderOpen,
  Upload,
  X,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { formatIpcError, ipc, type ImportMode, type ImportReport } from '../../lib/ipc';
import { useVaultStore } from '../../stores/vaultStore';
import { resolveVaultErrorMessage } from './vaultErrors';

export type PortabilityModalMode = 'export' | 'import';

export interface PortabilityModalProps {
  initialMode?: PortabilityModalMode;
  onClose: () => void;
  onImported?: () => Promise<void> | void;
}

const SOLARIUS_FILTERS = [{ name: 'Solarius Vault', extensions: ['solarius'] }];

/** Modal dialog for exporting and importing encrypted .solarius vault files. */
export function PortabilityModal({
  initialMode = 'export',
  onClose,
  onImported,
}: PortabilityModalProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const passwordId = useId();

  const [mode, setMode] = useState<PortabilityModalMode>(initialMode);
  const [picking, setPicking] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [exportSuccessPath, setExportSuccessPath] = useState<string | null>(null);

  const [sourcePath, setSourcePath] = useState<string | null>(null);
  const [sourcePassword, setSourcePassword] = useState('');
  const [importMode, setImportMode] = useState<ImportMode>('merge');
  const [importReport, setImportReport] = useState<ImportReport | null>(null);

  const mountedRef = useRef(true);
  const pickingRef = useRef(false);
  const submittingRef = useRef(false);
  const modeRef = useRef<PortabilityModalMode>(initialMode);
  const pickGenRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && !submitting && !picking) {
        event.preventDefault();
        onClose();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose, picking, submitting]);

  function handleModeSwitch(nextMode: PortabilityModalMode) {
    if (submitting || submittingRef.current || nextMode === mode) {
      return;
    }
    modeRef.current = nextMode;
    pickGenRef.current += 1;
    setMode(nextMode);
    setErrorMessage(null);
    setExportSuccessPath(null);
    setImportReport(null);
    setSourcePassword('');
  }

  async function runGuardedPicker<T>(
    expectedMode: PortabilityModalMode,
    invokePicker: () => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false }> {
    const pickGen = pickGenRef.current;
    pickingRef.current = true;
    setPicking(true);
    try {
      const value = await invokePicker();
      if (
        !mountedRef.current ||
        modeRef.current !== expectedMode ||
        pickGenRef.current !== pickGen
      ) {
        return { ok: false };
      }
      return { ok: true, value };
    } catch (err) {
      if (
        mountedRef.current &&
        modeRef.current === expectedMode &&
        pickGenRef.current === pickGen
      ) {
        setErrorMessage(formatIpcError(err));
      }
      return { ok: false };
    } finally {
      pickingRef.current = false;
      if (mountedRef.current) {
        setPicking(false);
      }
    }
  }

  async function handleExport() {
    if (submitting || submittingRef.current || pickingRef.current) {
      return;
    }
    setErrorMessage(null);
    setExportSuccessPath(null);

    const picked = await runGuardedPicker('export', () =>
      save({
        defaultPath: 'solarius-backup.solarius',
        filters: SOLARIUS_FILTERS,
      }),
    );
    if (!picked.ok || !picked.value) {
      return;
    }

    const destPath = picked.value;
    submittingRef.current = true;
    setSubmitting(true);
    try {
      await ipc.vaultExport(destPath);
      if (mountedRef.current && modeRef.current === 'export') {
        setExportSuccessPath(destPath);
      }
    } catch (err) {
      if (mountedRef.current && modeRef.current === 'export') {
        setErrorMessage(resolveVaultErrorMessage(err, t, 'password'));
      }
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  }

  async function handleChooseImportFile() {
    if (submitting || submittingRef.current || pickingRef.current) {
      return;
    }
    setErrorMessage(null);
    setImportReport(null);

    const picked = await runGuardedPicker('import', () =>
      open({
        multiple: false,
        filters: SOLARIUS_FILTERS,
      }),
    );
    if (!picked.ok) {
      return;
    }

    const resolved = Array.isArray(picked.value) ? picked.value[0] : picked.value;
    if (!resolved) {
      return;
    }
    setSourcePath(resolved);
  }

  async function handleImportSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting || submittingRef.current || pickingRef.current) {
      return;
    }

    setErrorMessage(null);
    setImportReport(null);

    if (!sourcePath) {
      setErrorMessage(t('portability.errors.fileRequired'));
      return;
    }
    if (sourcePassword.length === 0) {
      setErrorMessage(t('portability.errors.passwordRequired'));
      return;
    }

    submittingRef.current = true;
    setSubmitting(true);
    try {
      // Call ipc.vaultImport directly so failures remain scoped to this modal
      // instead of writing to vaultStore.error (rendered globally by AppShell).
      const report = await ipc.vaultImport(sourcePath, sourcePassword, importMode);
      if (!mountedRef.current) {
        return;
      }
      setSourcePassword('');
      setImportReport(report);
      try {
        if (onImported) {
          await onImported();
        } else {
          await Promise.all([
            useVaultStore.getState().loadVaultData(),
            useVaultStore.getState().refreshStatus(),
          ]);
        }
      } catch (reloadErr) {
        if (mountedRef.current) {
          setErrorMessage(resolveVaultErrorMessage(reloadErr, t, 'password'));
        }
      }
    } catch (err) {
      if (mountedRef.current) {
        setErrorMessage(resolveVaultErrorMessage(err, t, 'password'));
      }
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
    >
      <div className="w-full max-w-lg rounded-xl border border-[var(--border-color)] bg-[var(--bg-secondary)] p-6 shadow-2xl">
        <div className="mb-4 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <FileArchive className="h-4 w-4 text-[var(--accent)]" aria-hidden="true" />
            <h2 id={titleId} className="text-base font-semibold text-[var(--text-primary)]">
              {t('portability.title')}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting || picking}
            aria-label={t('common.close')}
            className="rounded-lg p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer disabled:opacity-50"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div
          role="tablist"
          aria-label={t('portability.title')}
          className="mb-5 grid grid-cols-2 gap-1 rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] p-1"
        >
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'export'}
            disabled={submitting}
            onClick={() => handleModeSwitch('export')}
            className={`inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer disabled:opacity-50 ${
              mode === 'export'
                ? 'bg-[var(--accent)] text-white'
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t('portability.tabs.export')}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'import'}
            disabled={submitting}
            onClick={() => handleModeSwitch('import')}
            className={`inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer disabled:opacity-50 ${
              mode === 'import'
                ? 'bg-[var(--accent)] text-white'
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Upload className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t('portability.tabs.import')}</span>
          </button>
        </div>

        {mode === 'export' ? (
          <div className="space-y-4">
            <p className="text-xs text-[var(--text-secondary)]">
              {t('portability.export.description')}
            </p>

            <div className="rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 py-2.5">
              <span className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
                {t('portability.export.destinationLabel')}
              </span>
              <p className="truncate font-mono text-xs text-[var(--text-primary)]">
                {exportSuccessPath ?? t('portability.export.destinationNone')}
              </p>
            </div>

            {errorMessage && (
              <div
                role="alert"
                className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400"
              >
                {errorMessage}
              </div>
            )}

            {exportSuccessPath && (
              <div className="flex items-start gap-2 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-3 py-2.5 text-xs text-emerald-300">
                <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                <span className="break-all">
                  {t('portability.export.success', { path: exportSuccessPath })}
                </span>
              </div>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={onClose}
                disabled={submitting || picking}
                className="rounded-lg border border-[var(--border-color)] bg-[var(--bg-tertiary)] px-4 py-2 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-50"
              >
                {t('common.close')}
              </button>
              <button
                type="button"
                onClick={() => void handleExport()}
                disabled={submitting || picking}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-4 py-2 text-xs font-semibold text-white hover:bg-[var(--accent-hover)] cursor-pointer disabled:opacity-50"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                <span>
                  {submitting
                    ? t('portability.export.exporting')
                    : t('portability.export.chooseAndExport')}
                </span>
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={(e) => void handleImportSubmit(e)} className="space-y-4" noValidate>
            <p className="text-xs text-[var(--text-secondary)]">
              {t('portability.import.description')}
            </p>

            <div>
              <span className="mb-1.5 block text-xs font-medium opacity-90">
                {t('portability.import.fileLabel')}
              </span>
              <div className="flex items-center gap-2">
                <div className="min-w-0 flex-1 rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 py-2">
                  <p
                    className="truncate font-mono text-xs text-[var(--text-primary)]"
                    title={sourcePath ?? undefined}
                  >
                    {sourcePath ?? t('portability.import.fileNone')}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void handleChooseImportFile()}
                  disabled={submitting || picking}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-[var(--border-color)] bg-[var(--bg-tertiary)] px-3 py-2 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-50"
                >
                  <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t('portability.import.chooseFile')}</span>
                </button>
              </div>
            </div>

            <div>
              <label htmlFor={passwordId} className="mb-1.5 block text-xs font-medium opacity-90">
                {t('portability.import.passwordLabel')}
              </label>
              <input
                id={passwordId}
                type="password"
                autoComplete="current-password"
                value={sourcePassword}
                onChange={(e) => setSourcePassword(e.target.value)}
                placeholder={t('portability.import.passwordPlaceholder')}
                disabled={submitting}
                className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 py-2 text-sm focus:border-[var(--accent)] focus:outline-none disabled:opacity-50"
              />
              <p className="mt-1 text-[11px] text-[var(--text-secondary)]">
                {t('portability.import.fido2Hint')}
              </p>
            </div>

            <fieldset className="space-y-2" disabled={submitting}>
              <legend className="text-xs font-medium opacity-90">
                {t('portability.import.modeLabel')}
              </legend>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {(['merge', 'replace'] as ImportMode[]).map((option) => (
                  <label
                    key={option}
                    className={`flex cursor-pointer items-start gap-2 rounded-lg border p-3 text-xs transition-colors ${
                      importMode === option
                        ? 'border-[var(--accent)] bg-[var(--accent-muted)]'
                        : 'border-[var(--border-color)] bg-[var(--bg-primary)] hover:bg-[var(--bg-hover)]'
                    }`}
                  >
                    <input
                      type="radio"
                      name="import-mode"
                      value={option}
                      checked={importMode === option}
                      onChange={() => {
                        setImportMode(option);
                        setErrorMessage(null);
                      }}
                      className="mt-0.5 accent-[var(--accent)]"
                    />
                    <div>
                      <span className="block font-semibold text-[var(--text-primary)]">
                        {t(`portability.import.modes.${option}.label`)}
                      </span>
                      <span className="mt-0.5 block text-[11px] text-[var(--text-secondary)]">
                        {t(`portability.import.modes.${option}.description`)}
                      </span>
                    </div>
                  </label>
                ))}
              </div>
            </fieldset>

            {importMode === 'replace' && (
              <div className="flex items-start gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 p-3 text-xs text-amber-300">
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                <p>{t('portability.import.replaceWarning')}</p>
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

            {importReport && (
              <div
                data-testid="import-report"
                className="rounded-lg border border-emerald-500/35 bg-emerald-500/10 p-3 text-xs text-emerald-300 space-y-2"
              >
                <div className="flex items-center gap-1.5 font-semibold">
                  <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{t('portability.import.successTitle')}</span>
                </div>
                <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-[11px]">
                  <div className="flex items-center justify-between">
                    <dt>{t('portability.import.report.addedHosts')}</dt>
                    <dd className="font-mono font-semibold">{importReport.added_hosts}</dd>
                  </div>
                  <div className="flex items-center justify-between">
                    <dt>{t('portability.import.report.renamedHosts')}</dt>
                    <dd className="font-mono font-semibold">{importReport.renamed_hosts}</dd>
                  </div>
                  <div className="flex items-center justify-between">
                    <dt>{t('portability.import.report.addedKeys')}</dt>
                    <dd className="font-mono font-semibold">{importReport.added_keys}</dd>
                  </div>
                  <div className="flex items-center justify-between">
                    <dt>{t('portability.import.report.addedGroups')}</dt>
                    <dd className="font-mono font-semibold">{importReport.added_groups}</dd>
                  </div>
                </dl>
              </div>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={onClose}
                disabled={submitting || picking}
                className="rounded-lg border border-[var(--border-color)] bg-[var(--bg-tertiary)] px-4 py-2 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-50"
              >
                {t('common.close')}
              </button>
              <button
                type="submit"
                disabled={submitting || picking}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-4 py-2 text-xs font-semibold text-white hover:bg-[var(--accent-hover)] cursor-pointer disabled:opacity-50"
              >
                <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                <span>
                  {submitting
                    ? t('portability.import.importing')
                    : t('portability.import.submit')}
                </span>
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
