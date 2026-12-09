import { useEffect, useState } from 'react';
import { AlertTriangle, Check, Copy } from 'lucide-react';
import { useTranslation } from 'react-i18next';

export interface RecoveryKeyModalProps {
  recoveryKey: string;
  onClose: () => void;
  isOpen?: boolean;
}

/** Modal displaying a newly generated SOL-... recovery key once with copy-once warning. */
export function RecoveryKeyModal({ recoveryKey, onClose, isOpen = true }: RecoveryKeyModalProps) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState(false);

  useEffect(() => {
    setCopied(false);
    setCopyError(false);
  }, [recoveryKey, isOpen]);

  if (!isOpen) {
    return null;
  }

  async function handleCopy() {
    setCopyError(false);
    try {
      await navigator.clipboard.writeText(recoveryKey);
      setCopied(true);
    } catch {
      setCopyError(true);
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="recovery-key-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
    >
      <div className="w-full max-w-md rounded-xl border border-slate-500/25 bg-[var(--bg-secondary)] p-6 shadow-2xl">
        <h2 id="recovery-key-modal-title" className="text-lg font-semibold tracking-tight mb-3">
          {t('vault.recovery.title')}
        </h2>

        <div className="mb-4 flex items-start gap-2.5 rounded-lg border border-amber-500/35 bg-amber-500/10 p-3 text-xs text-amber-300">
          <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
          <p>{t('vault.recovery.copyOnceWarning')}</p>
        </div>

        <div className="mb-4 rounded-lg border border-slate-500/30 bg-[var(--bg-primary)] p-3 text-center">
          <code className="font-mono text-sm tracking-wider select-all break-all">
            {recoveryKey}
          </code>
        </div>

        {copyError && (
          <p role="alert" className="mb-3 text-xs text-red-400">
            {t('vault.recovery.copyFailed')}
          </p>
        )}

        <div className="flex flex-col gap-2">
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="inline-flex items-center justify-center gap-2 rounded-lg border border-slate-500/30 px-4 py-2 text-sm font-medium hover:bg-slate-500/15 transition-colors cursor-pointer"
          >
            {copied ? (
              <>
                <Check className="h-4 w-4 text-emerald-400" aria-hidden="true" />
                <span>{t('vault.recovery.copied')}</span>
              </>
            ) : (
              <>
                <Copy className="h-4 w-4" aria-hidden="true" />
                <span>{t('vault.recovery.copyButton')}</span>
              </>
            )}
          </button>

          <button
            type="button"
            onClick={onClose}
            className="w-full rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-semibold text-white transition-opacity hover:opacity-90 cursor-pointer"
          >
            {t('vault.recovery.acknowledgeClose')}
          </button>
        </div>
      </div>
    </div>
  );
}
