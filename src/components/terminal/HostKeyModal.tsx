import { ShieldAlert, ShieldQuestion } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { HostKeyPromptData } from '../../lib/ipc';

export type HostKeyModalState =
  | { mode: 'prompt'; prompt: HostKeyPromptData }
  | { mode: 'mismatch'; host: string; port: number; message: string };

export interface HostKeyModalProps {
  state: HostKeyModalState;
  onAccept?: () => void;
  onReject?: () => void;
  onClose: () => void;
}

/** TOFU unknown host key approval modal and MITM host key mismatch hard-block alert. */
export function HostKeyModal({ state, onAccept, onReject, onClose }: HostKeyModalProps) {
  const { t } = useTranslation();

  if (state.mode === 'mismatch') {
    const target = state.host ? `${state.host}:${state.port}` : null;
    return (
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="host-key-mismatch-title"
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
      >
        <div className="w-full max-w-lg rounded-xl border border-red-500/60 bg-[var(--bg-secondary)] p-6 shadow-2xl">
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-red-500/15 text-red-400">
              <ShieldAlert className="h-5 w-5" aria-hidden="true" />
            </div>
            <div>
              <h2
                id="host-key-mismatch-title"
                className="text-base font-semibold text-red-400"
              >
                {t('hostKey.mismatchTitle')}
              </h2>
              <p className="mt-1 text-xs leading-relaxed text-[var(--text-secondary)]">
                {t('hostKey.mismatchWarning')}
              </p>
            </div>
          </div>

          <div className="mt-4 space-y-2 rounded-lg border border-red-500/30 bg-red-950/20 p-3 text-xs">
            {target && (
              <div className="flex items-center justify-between gap-2">
                <span className="text-[var(--text-secondary)]">{t('hostKey.hostLabel')}</span>
                <span className="font-mono text-[var(--text-primary)]">{target}</span>
              </div>
            )}
            <div>
              <span className="block text-[var(--text-secondary)]">{t('hostKey.detailsLabel')}</span>
              <p className="mt-1 break-all font-mono text-red-300">{state.message}</p>
            </div>
          </div>

          <div className="mt-5 flex justify-end">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg bg-red-600 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-red-500"
            >
              {t('common.close')}
            </button>
          </div>
        </div>
      </div>
    );
  }

  const { prompt } = state;
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="host-key-prompt-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-sm"
    >
      <div className="w-full max-w-lg rounded-xl border border-amber-500/40 bg-[var(--bg-secondary)] p-6 shadow-2xl">
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-amber-500/15 text-amber-400">
            <ShieldQuestion className="h-5 w-5" aria-hidden="true" />
          </div>
          <div>
            <h2
              id="host-key-prompt-title"
              className="text-base font-semibold text-[var(--text-primary)]"
            >
              {t('hostKey.promptTitle')}
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-[var(--text-secondary)]">
              {t('hostKey.promptDescription')}
            </p>
          </div>
        </div>

        <dl className="mt-4 space-y-2 rounded-lg border border-[var(--border-color)] bg-[var(--bg-tertiary)] p-3 text-xs">
          <div className="flex items-center justify-between gap-3">
            <dt className="text-[var(--text-secondary)]">{t('hostKey.hostLabel')}</dt>
            <dd className="font-mono text-[var(--text-primary)]">
              {prompt.host}:{prompt.port}
            </dd>
          </div>
          <div className="flex items-center justify-between gap-3">
            <dt className="text-[var(--text-secondary)]">{t('hostKey.keyTypeLabel')}</dt>
            <dd className="font-mono text-[var(--text-primary)]">{prompt.key_type}</dd>
          </div>
          <div>
            <dt className="text-[var(--text-secondary)]">{t('hostKey.fingerprintLabel')}</dt>
            <dd className="mt-1 break-all rounded bg-[var(--bg-primary)] px-2 py-1.5 font-mono text-[var(--text-primary)]">
              {prompt.fingerprint_sha256}
            </dd>
          </div>
        </dl>

        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={onReject}
            className="rounded-lg border border-[var(--border-color)] bg-[var(--bg-tertiary)] px-4 py-2 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
          >
            {t('hostKey.reject')}
          </button>
          <button
            type="button"
            onClick={onAccept}
            className="rounded-lg bg-[var(--accent)] px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-[var(--accent-hover)]"
          >
            {t('hostKey.trustAndConnect')}
          </button>
        </div>
      </div>
    </div>
  );
}
