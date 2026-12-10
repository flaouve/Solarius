import { ArrowDownToLine, ArrowUpFromLine, X, Ban } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { TransferDirection } from '../../lib/ipc';
import { formatBytes } from './sftpUtils';

export type TransferStatus = 'transferring' | 'completed' | 'cancelled' | 'error';

export interface TransferItem {
  transferId: string;
  direction: TransferDirection;
  fileName: string;
  remotePath: string;
  bytesTransferred: number;
  totalBytes: number | null;
  status: TransferStatus;
  errorMessage?: string;
}

export interface TransferBarProps {
  transfers: TransferItem[];
  onCancel: (transferId: string) => void;
  onDismiss?: (transferId: string) => void;
  onClearCompleted?: () => void;
}

function computeProgressPercent(item: TransferItem): number {
  if (item.status === 'completed') {
    return 100;
  }
  if (item.totalBytes === null || item.totalBytes <= 0) {
    return 0;
  }
  return Math.min(100, Math.round((item.bytesTransferred / item.totalBytes) * 100));
}

function statusBadgeClass(status: TransferStatus): string {
  switch (status) {
    case 'completed':
      return 'bg-emerald-500/15 text-emerald-400';
    case 'cancelled':
      return 'bg-amber-500/15 text-amber-400';
    case 'error':
      return 'bg-red-500/15 text-red-400';
    case 'transferring':
    default:
      return 'bg-[var(--accent-muted)] text-[var(--accent)]';
  }
}

/** Bottom queue panel showing active and recent SFTP file transfers with progress and cancel. */
export function TransferBar({
  transfers,
  onCancel,
  onDismiss,
  onClearCompleted,
}: TransferBarProps) {
  const { t } = useTranslation();

  if (transfers.length === 0) {
    return null;
  }

  const hasFinished = transfers.some((item) => item.status !== 'transferring');

  return (
    <section
      aria-label={t('sftp.transfers.title')}
      className="border-t border-[var(--border-color)] bg-[var(--bg-secondary)] px-6 py-3"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
          {t('sftp.transfers.title')} ({transfers.length})
        </h2>
        {hasFinished && onClearCompleted && (
          <button
            type="button"
            onClick={onClearCompleted}
            className="text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            {t('sftp.transfers.clearCompleted')}
          </button>
        )}
      </div>

      <div className="max-h-40 space-y-2 overflow-y-auto">
        {transfers.map((item) => {
          const percent = computeProgressPercent(item);
          const progressText =
            item.totalBytes !== null
              ? `${formatBytes(item.bytesTransferred)} / ${formatBytes(item.totalBytes)}`
              : formatBytes(item.bytesTransferred);
          const isTransferring = item.status === 'transferring';

          return (
            <div
              key={item.transferId}
              className="rounded-lg border border-[var(--border-color)] bg-[var(--bg-tertiary)] px-3 py-2"
            >
              <div className="flex items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2">
                  {item.direction === 'upload' ? (
                    <ArrowUpFromLine
                      className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]"
                      aria-hidden="true"
                    />
                  ) : (
                    <ArrowDownToLine
                      className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]"
                      aria-hidden="true"
                    />
                  )}
                  <span className="text-xs font-medium text-[var(--text-secondary)]">
                    {t(`sftp.transfers.${item.direction}`)}
                  </span>
                  <span className="truncate text-xs font-semibold text-[var(--text-primary)]" title={item.remotePath}>
                    {item.fileName}
                  </span>
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  <span className="font-mono text-[11px] text-[var(--text-secondary)]">
                    {progressText} ({percent}%)
                  </span>
                  <span
                    className={`rounded-md px-2 py-0.5 text-[11px] font-medium ${statusBadgeClass(item.status)}`}
                  >
                    {t(`sftp.transfers.${item.status}`)}
                  </span>
                  {isTransferring ? (
                    <button
                      type="button"
                      onClick={() => onCancel(item.transferId)}
                      aria-label={`${t('sftp.transfers.cancel')} ${item.fileName}`}
                      className="inline-flex items-center gap-1 rounded-md border border-red-500/40 bg-red-500/10 px-2 py-0.5 text-[11px] font-medium text-red-400 hover:bg-red-500/20 cursor-pointer"
                    >
                      <Ban className="h-3 w-3" aria-hidden="true" />
                      <span>{t('common.cancel')}</span>
                    </button>
                  ) : (
                    onDismiss && (
                      <button
                        type="button"
                        onClick={() => onDismiss(item.transferId)}
                        aria-label={`${t('sftp.transfers.dismiss')} ${item.fileName}`}
                        className="rounded p-0.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                      >
                        <X className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    )
                  )}
                </div>
              </div>

              <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-primary)]">
                <div
                  role="progressbar"
                  aria-label={`${item.fileName} ${t(`sftp.transfers.${item.status}`)}`}
                  aria-valuenow={percent}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  style={{ width: `${percent}%` }}
                  className={`h-full transition-all duration-150 ${
                    item.status === 'error'
                      ? 'bg-red-500'
                      : item.status === 'cancelled'
                        ? 'bg-amber-500'
                        : item.status === 'completed'
                          ? 'bg-emerald-500'
                          : 'bg-[var(--accent)]'
                  }`}
                />
              </div>

              {item.status === 'error' && item.errorMessage && (
                <p className="mt-1 text-[11px] text-red-400">{item.errorMessage}</p>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
